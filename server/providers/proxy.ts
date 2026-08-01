// Browser proxy core — proxies browser requests to the target AI provider.
// Injects Authorization from the client's `x-provider-key` header, and passes
// SSE streaming responses back unchanged so OpenAI SDK streaming works.
// Ported verbatim from the old Vercel Edge function api/proxy.ts.
//
// URL scheme:
//   /api/proxy/openai/v1/models
//   /api/proxy/nvidia/v1/chat/completions
//   /api/proxy/anthropic/v1/messages
//   /api/proxy/openrouter/api/v1/models
//   /api/proxy/custom/<path>?target=<upstream-base>
import { TARGETS, HOP_BY_HOP } from "../config/constants.js";
import type { CoreRequest, CoreResponse } from "../utils/http.js";
import { jsonResponse } from "../utils/http.js";
import { handleGoogleChatCompletion } from "./google.js";

export interface ProxyContext {
  req: CoreRequest;
  /** Path remainder after /api/proxy/ (e.g. "openai/v1/chat/completions"). */
  rawPath: string;
  /** Full parsed query string (forwarded upstream). */
  query: URLSearchParams;
}

export async function handleProxyRequest(
  ctx: ProxyContext
): Promise<CoreResponse> {
  const { req, rawPath } = ctx;
  if (!rawPath) {
    return jsonResponse(400, { error: "Missing proxy path." });
  }

  const [providerKey, ...rest] = rawPath.split("/");
  const upstreamPath = "/" + rest.join("/");

  let upstreamBase: string | undefined = TARGETS[providerKey];
  if (providerKey === "custom") {
    const target = ctx.query.get("target");
    if (!target) return jsonResponse(400, { error: "Missing ?target=<base-url>" });
    try {
      const parsed = new URL(target);
      upstreamBase = `${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\/$/, "")}`;
    } catch {
      return jsonResponse(400, { error: "Invalid ?target URL" });
    }
  }
  if (!upstreamBase) {
    return jsonResponse(400, { error: `Unknown provider "${providerKey}"` });
  }

  const forwardedParams = new URLSearchParams(ctx.query);
  forwardedParams.delete("target");
  forwardedParams.delete("__p");

  const providerToken = req.header("x-provider-key");

  // Google's Generative Language API uses query parameter auth
  if (providerKey === "google" && providerToken) {
    forwardedParams.set("key", providerToken);
  }

  const qs = forwardedParams.toString();
  const targetURL = upstreamBase + upstreamPath + (qs ? "?" + qs : "");

  // Build the upstream header set, forwarding the client's headers minus the
  // ones we rewrite or that must never cross a proxy boundary.
  const outHeaders: Record<string, string> = {};
  for (const [key, value] of Object.entries(req.rawHeaders())) {
    if (!value) continue;
    const k = key.toLowerCase();
    if (HOP_BY_HOP.has(k)) continue;
    if (k === "host" || k === "origin" || k === "referer") continue;
    if (k === "x-provider-key") continue;
    if (k === "x-provider-cookie") continue;
    if (k.startsWith("x-vercel-") || k.startsWith("cf-")) continue;
    outHeaders[key] = Array.isArray(value) ? value.join(",") : value;
  }

  if (providerToken && providerKey !== "google") {
    // For Anthropic Messages API endpoints, use x-api-key header
    // (e.g., api.anthropic.com, Lumosel, and other Claude-native gateways)
    if (upstreamPath.includes("/messages") || providerKey === "anthropic") {
      outHeaders["x-api-key"] = providerToken;
    } else {
      // For OpenAI-compatible endpoints, use Authorization: Bearer
      outHeaders["Authorization"] = `Bearer ${providerToken}`;
    }
  }

  // Cookie-based auth: client sends the cookie string in x-provider-cookie
  // (browsers can't set the Cookie header directly from fetch). We rewrite it
  // into a real Cookie header on the upstream request.
  const providerCookie = req.header("x-provider-cookie");
  if (providerCookie) {
    outHeaders["Cookie"] = providerCookie;
  }

  const method = req.method.toUpperCase();
  const hasBody = method !== "GET" && method !== "HEAD";

  // Google Gemini requires special translation from OpenAI format
  if (providerKey === "google" && upstreamPath.includes("/chat/completions")) {
    if (!providerToken) {
      return jsonResponse(401, { error: "Missing API key for Google provider" });
    }
    return handleGoogleChatCompletion(req, providerToken);
  }

  try {
    const upstream = await fetch(targetURL, {
      method,
      headers: outHeaders,
      body: hasBody ? await req.rawBody() : undefined,
      redirect: "follow",
    });

    const headers: Record<string, string> = {};
    upstream.headers.forEach((v, k) => {
      const lk = k.toLowerCase();
      if (HOP_BY_HOP.has(lk)) return;
      if (lk === "content-encoding" || lk === "content-length") return;
      headers[k] = v;
    });

    return {
      status: upstream.status,
      statusText: upstream.statusText,
      headers,
      streamBody: upstream.body,
    };
  } catch (err) {
    return jsonResponse(502, {
      error: err instanceof Error ? err.message : "Proxy fetch failed",
    });
  }
}
