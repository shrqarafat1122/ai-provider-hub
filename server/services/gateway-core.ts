// Gateway core — the OpenAI-compatible endpoint the user hits with their own
// "ah-…" key from anywhere. Flow:
//   1. Authenticate the ah- key → uid.
//   2. Load the user's providers + models from Firestore.
//   3. Resolve which provider serves the requested model (auto-detect).
//   4. Try that provider's keys in order (fallback on 401/403/429/5xx/network).
//   5. Stream the upstream response straight back (SSE passes through unchanged).
//
// Supported sub-paths (OpenAI-compatible):
//   POST chat/completions   → provider /chat/completions
//   POST completions        → provider /completions
//   POST embeddings         → provider /embeddings
//   POST messages           → provider /messages (Anthropic-native)
//   GET  models             → aggregate of the user's saved models + combos
import { resolveApiKey } from "./api-keys.js";
import { readKV, writeKV } from "./kv.js";
import {
  baseURLFor,
  resolveAttempts,
  providerKeys,
  type GwCombo,
  type GwModel,
  type GwProvider,
  type ResolvedRoute,
} from "./upstreams.js";
import { bearerToken } from "./auth.js";
import { recordUsage } from "./usage.js";
import { jsonResponse, type CoreRequest, type CoreResponse } from "../utils/http.js";

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "transfer-encoding",
  "te",
  "trailer",
  "upgrade",
  "proxy-authorization",
  "proxy-authenticate",
]);

// Temporary debug logging for streaming debugging. Enable with GATEWAY_DEBUG=1.
// Logs the full request → upstream → first token → chunks → close lifecycle.
const DEBUG = process.env.GATEWAY_DEBUG === "1";
function debug(...args: unknown[]): void {
  if (!DEBUG) return;
  // eslint-disable-next-line no-console
  console.log("[gateway]", ...args);
}

// Status codes worth retrying with the next key. 401/403 → this key is bad;
// 429 → this key is rate-limited; 5xx → upstream hiccup, another key/region
// may succeed.
function shouldFallback(status: number): boolean {
  return (
    status === 401 ||
    status === 403 ||
    status === 404 ||
    status === 429 ||
    status >= 500
  );
}

export async function handleGateway(
  req: CoreRequest,
  nowMs: number
): Promise<CoreResponse> {
  // ── 1. Auth ────────────────────────────────────────────────────────────
  const raw = bearerToken(req);
  if (!raw) {
    return jsonResponse(401, {
      error: {
        message: "Missing API key. Send `Authorization: Bearer ah-…`.",
        type: "auth",
      },
    });
  }
  const uid = await resolveApiKey(raw);
  if (!uid) {
    return jsonResponse(401, {
      error: { message: "Invalid or revoked API key.", type: "auth" },
    });
  }

  const path = req.subPath.replace(/^\/+/, "").replace(/\/+$/, "").toLowerCase();

  // ── Load the user's connected providers + models + combos ───────────────
  const [providers, models, combos] = await Promise.all([
    readKV<GwProvider[]>(uid, "providers", []),
    readKV<GwModel[]>(uid, "models", []),
    readKV<GwCombo[]>(uid, "combos", []),
  ]);

  // ── GET models: return the user's saved models + combos in list shape ────
  if (path === "models" || path === "v1/models") {
    return jsonResponse(200, {
      object: "list",
      data: [
        ...models.map((m) => ({
          id: displayModelId(m.modelId),
          object: "model",
          owned_by: m.providerKey,
        })),
        ...combos
          .filter((c) => (c.name ?? "").trim())
          .map((c) => ({
            id: c.name,
            object: "model",
            owned_by: "combo",
          })),
      ],
    });
  }

  // ── POST inference endpoints ─────────────────────────────────────────────
  const endpoint = matchEndpoint(path);
  if (!endpoint) {
    return jsonResponse(400, {
      error: {
        message: `Unsupported gateway path "/${path}".`,
        type: "invalid_request",
      },
    });
  }

  let body: Record<string, unknown>;
  try {
    body = await req.json<Record<string, unknown>>();
  } catch {
    return jsonResponse(400, {
      error: { message: "Request body must be valid JSON.", type: "invalid_request" },
    });
  }

  const requestedModel = String(body.model ?? "");
  const resolved = resolveAttempts(requestedModel, providers, models, combos);
  if ("error" in resolved) {
    return jsonResponse(resolved.status, {
      error: { message: resolved.error, type: "invalid_request" },
    });
  }

  // When the caller uses /messages (Anthropic-native, e.g. Claude Desktop) but
  // the target provider speaks OpenAI format, we auto-translate the request body
  // and response so combos "just work" regardless of provider format.

  const wantsStream = body.stream === true;
  const startedAt = Date.now();
  debug(
    `incoming ${req.method} /${path} model=${JSON.stringify(
      requestedModel
    )} stream=${wantsStream}`
  );

  // Flatten the ordered attempts (combo members, or a single model) into a
  // flat list of concrete (provider, modelId, cred) tries. Combo priority is
  // the outer order; each member's own multi-key fallback is the inner order.
  type Try = { route: ResolvedRoute; cred: string };
  const tries: Try[] = [];
  for (const route of resolved.attempts) {
    if (!baseURLFor(route.provider)) continue; // no base URL → unusable
    const authList =
      route.provider.authMode === "cookie"
        ? [route.provider.cookie ?? ""].filter(Boolean)
        : route.keys.length
        ? route.keys
        : providerKeys(route.provider);
    for (const cred of authList) tries.push({ route, cred });
  }

  if (!tries.length) {
    return jsonResponse(400, {
      error: {
        message: `No usable provider/key found for "${requestedModel}". Check the provider's base URL and API key in the app.`,
        type: "invalid_request",
      },
    });
  }

  // ── Fallback loop over every (member × key) attempt in priority order ─────
  let lastStatus = 502;
  let lastText = "All provider attempts failed.";
  for (let i = 0; i < tries.length; i++) {
    const { route, cred } = tries[i];
    const { provider, modelId } = route;

    // Determine if we need to translate between Anthropic ↔ OpenAI formats.
    const isAnthropicProvider = (provider.apiFormat ?? "openai") === "anthropic";
    const needsTranslation = endpoint === "/messages" && !isAnthropicProvider;
    const isGoogleProvider =
      provider.key === "google" ||
      (provider.baseURL ?? "").includes("generativelanguage.googleapis.com");

    let actualEndpoint: string;
    let targetURL: string;
    let upstreamBody: string;

    if (needsTranslation && isGoogleProvider) {
      // Google uses its own API format — translate Anthropic → Google directly.
      const googleRequest = anthropicToGoogle(body, modelId);
      const streamEndpoint = wantsStream
        ? "streamGenerateContent"
        : "generateContent";
      targetURL = `https://generativelanguage.googleapis.com/v1beta/models/${modelId}:${streamEndpoint}?key=${encodeURIComponent(cred)}`;
      upstreamBody = JSON.stringify(googleRequest);
      actualEndpoint = endpoint; // just for header building — we override URL
    } else if (needsTranslation) {
      // Standard OpenAI-format provider — translate Anthropic → OpenAI.
      actualEndpoint = "/chat/completions";
      targetURL = baseURLFor(provider).replace(/\/$/, "") + actualEndpoint;
      upstreamBody = JSON.stringify(anthropicToOpenAI(body, modelId));
    } else {
      actualEndpoint = endpoint;
      targetURL = baseURLFor(provider).replace(/\/$/, "") + actualEndpoint;
      upstreamBody = JSON.stringify({ ...body, model: modelId });
    }

    // Google uses query-param auth, not headers.
    const headers =
      isGoogleProvider && needsTranslation
        ? new Headers({ "Content-Type": "application/json" })
        : buildUpstreamHeaders(provider, cred, actualEndpoint);

    let upstream: Response;
    try {
      debug(
        `outgoing provider=${provider.key} model=${modelId} endpoint=${actualEndpoint} attempt=${i + 1}/${tries.length} stream=${wantsStream}`
      );
      upstream = await fetch(targetURL, {
        method: "POST",
        headers,
        body: upstreamBody,
      });
      debug(`upstream status=${upstream.status} after ${Date.now() - startedAt}ms`);
    } catch (err) {
      lastStatus = 502;
      lastText = err instanceof Error ? err.message : "Upstream fetch failed.";
      continue; // network error → try next attempt
    }

    if (shouldFallback(upstream.status) && i < tries.length - 1) {
      lastStatus = upstream.status;
      lastText = await safeText(upstream);
      debug(`fallback on status=${upstream.status}: ${lastText}`);
      continue; // try next attempt
    }

    // Success (or final attempt) → relay this response to the caller.
    void recordUsage(uid, provider.id, modelId, nowMs).catch(() => {});
    debug(`completed after ${Date.now() - startedAt}ms (status ${upstream.status})`);

    if (needsTranslation && isGoogleProvider) {
      return await translateGoogleResponseToAnthropic(
        upstream,
        wantsStream,
        modelId
      );
    }
    if (needsTranslation) {
      // Translate the OpenAI response back to Anthropic Messages format
      return await translateResponseToAnthropic(upstream, wantsStream, modelId);
    }
    return relay(upstream, wantsStream);
  }

  return jsonResponse(lastStatus, {
    error: {
      message: `All ${tries.length} attempt(s) failed. Last upstream error: ${lastText}`,
      type: "upstream_error",
    },
  });
}

// Build the auth headers for an upstream request. OpenAI-compatible providers
// use `Authorization: Bearer`; Anthropic-native ones (apiFormat "anthropic",
// or when the caller hit the /messages endpoint directly) use `x-api-key` +
// `anthropic-version`. Cookie-auth providers send a raw Cookie header.
function buildUpstreamHeaders(
  provider: GwProvider,
  cred: string,
  endpoint: string
): Headers {
  const headers = new Headers();
  headers.set("Content-Type", "application/json");
  const isAnthropic =
    provider.apiFormat === "anthropic" || endpoint === "/messages";
  if (provider.authMode === "cookie") {
    headers.set("Cookie", cred);
  } else if (isAnthropic) {
    headers.set("x-api-key", cred);
    headers.set("anthropic-version", "2023-06-01");
  } else {
    headers.set("Authorization", `Bearer ${cred}`);
  }
  if (provider.organization)
    headers.set("OpenAI-Organization", provider.organization);
  if (provider.extraHeaders) {
    for (const [k, v] of Object.entries(provider.extraHeaders))
      headers.set(k, v);
  }
  return headers;
}

// ── Format translation: Anthropic Messages ↔ OpenAI chat/completions ────────
// When Claude Desktop calls /v1/messages but the combo member uses an
// OpenAI-format provider (Google, OpenAI, NVIDIA, etc.), we convert on the fly.
//
// IMPORTANT: the two stream translators below are PUSH-based. They use a
// TransformStream and actively read the upstream in a background loop. The
// previous pull-based ReadableStream implementation dead-locked: whenever an
// upstream chunk produced zero output chunks (e.g. a finish-reason-only chunk
// or the `data: [DONE]` event), pull() resolved with an empty queue and the
// stream machinery never invoked pull() again — the pending consumer read
// promise never resolved, the response never finished, and Claude Desktop spun
// its timer forever. This is the root cause of the hanging/partial streams.

function extractSystemText(sys: unknown): string {
  if (typeof sys === "string") return sys;
  if (Array.isArray(sys)) {
    return (sys as Array<{ text?: string }>)
      .map((b) => b.text ?? "")
      .join("\n");
  }
  return "";
}

export function anthropicToOpenAI(
  body: Record<string, unknown>,
  modelId: string
): Record<string, unknown> {
  const messages: Array<Record<string, unknown>> = [];

  // Anthropic puts system text in a top-level `system` field.
  const sysText = extractSystemText(body.system);
  if (sysText) messages.push({ role: "system", content: sysText });

  // Convert messages. Every content block type is preserved so the upstream
  // model sees the full conversation (fixes truncated / "Hello!" responses).
  const inMsgs = (body.messages ?? []) as Array<{
    role: string;
    content?: string | Array<Record<string, unknown>>;
  }>;

  for (const msg of inMsgs) {
    if (msg.role === "assistant") {
      const blocks = Array.isArray(msg.content) ? msg.content : null;
      let text = "";
      const toolCalls: Array<Record<string, unknown>> = [];
      if (blocks) {
        for (const b of blocks) {
          if (b.type === "text") text += String(b.text ?? "");
          else if (b.type === "tool_use") {
            toolCalls.push({
              id: String(b.id ?? ""),
              type: "function",
              function: {
                name: String(b.name ?? ""),
                arguments: JSON.stringify(b.input ?? {}),
              },
            });
          }
        }
      } else {
        text = String(msg.content ?? "");
      }
      const out: Record<string, unknown> = { role: "assistant", content: text };
      if (toolCalls.length) out.tool_calls = toolCalls;
      messages.push(out);
    } else {
      // user (or any other role)
      const blocks = Array.isArray(msg.content) ? msg.content : null;
      if (!blocks) {
        messages.push({ role: "user", content: String(msg.content ?? "") });
        continue;
      }
      const parts: Array<Record<string, unknown>> = [];
      for (const b of blocks) {
        if (b.type === "text") {
          if (b.text) parts.push({ type: "text", text: String(b.text) });
        } else if (b.type === "image") {
          const src = (b.source ?? {}) as {
            type?: string;
            media_type?: string;
            data?: string;
            url?: string;
          };
          if (src.type === "base64" && src.data) {
            parts.push({
              type: "image_url",
              image_url: {
                url: `data:${src.media_type ?? "image/png"};base64,${src.data}`,
              },
            });
          } else if (src.type === "url" && src.url) {
            parts.push({ type: "image_url", image_url: { url: src.url } });
          }
        } else if (b.type === "tool_result") {
          // Preserve tool output so the model keeps its full context.
          const resText =
            typeof b.content === "string"
              ? b.content
              : Array.isArray(b.content)
              ? (b.content as Array<{ text?: string }>)
                  .map((x) => x.text ?? "")
                  .join("\n")
              : "";
          if (resText) parts.push({ type: "text", text: resText });
        }
      }
      if (parts.length) messages.push({ role: "user", content: parts });
      else messages.push({ role: "user", content: "" });
    }
  }

  const result: Record<string, unknown> = {
    model: modelId,
    messages,
  };

  if (body.stream === true) result.stream = true;
  if (body.max_tokens != null) result.max_tokens = body.max_tokens;
  if (body.temperature != null) result.temperature = body.temperature;
  if (body.top_p != null) result.top_p = body.top_p;
  if (body.stop_sequences != null) result.stop = body.stop_sequences;
  else if (body.stop != null) result.stop = body.stop;

  // Forward tool definitions (Anthropic → OpenAI function schema).
  if (Array.isArray(body.tools) && body.tools.length) {
    result.tools = (body.tools as Array<Record<string, unknown>>)
      .filter((t) => t && t.name)
      .map((t) => ({
        type: "function",
        function: {
          name: String(t.name),
          description: typeof t.description === "string" ? t.description : "",
          parameters: (t.input_schema ?? {}) as Record<string, unknown>,
        },
      }));
  }

  // Forward tool_choice (auto / any / tool:"name").
  if (body.tool_choice) {
    const tc = body.tool_choice as { type?: string; name?: string };
    if (tc.type === "auto") result.tool_choice = "auto";
    else if (tc.type === "any" || tc.type === "required")
      result.tool_choice = "required";
    else if (tc.type === "tool" && tc.name)
      result.tool_choice = {
        type: "function",
        function: { name: tc.name },
      };
    else result.tool_choice = "auto";
  }

  return result;
}

// ── Anthropic → Google Generative Language API ──────────────────────────────

export function anthropicToGoogle(
  body: Record<string, unknown>,
  _modelId: string
): Record<string, unknown> {
  const contents: Array<{
    role: string;
    parts: Array<Record<string, unknown>>;
  }> = [];

  const inMsgs = (body.messages ?? []) as Array<{
    role: string;
    content?: string | Array<Record<string, unknown>>;
  }>;

  for (const msg of inMsgs) {
    const role = msg.role === "assistant" ? "model" : "user";
    const parts: Array<Record<string, unknown>> = [];
    const blocks = Array.isArray(msg.content) ? msg.content : null;

    if (!blocks) {
      const text = String(msg.content ?? "");
      if (text.trim()) parts.push({ text });
    } else {
      for (const b of blocks) {
        if (b.type === "text" && b.text) {
          parts.push({ text: String(b.text) });
        } else if (b.type === "image") {
          const src = (b.source ?? {}) as {
            type?: string;
            media_type?: string;
            data?: string;
            url?: string;
          };
          if (src.type === "base64" && src.data) {
            parts.push({
              inlineData: {
                mimeType: src.media_type ?? "image/png",
                data: src.data,
              },
            });
          } else if (src.type === "url" && src.url) {
            parts.push({
              inlineData: { mimeType: "image/jpeg", data: src.url },
            });
          }
        } else if (b.type === "tool_result") {
          const resText =
            typeof b.content === "string"
              ? b.content
              : Array.isArray(b.content)
              ? (b.content as Array<{ text?: string }>)
                  .map((x) => x.text ?? "")
                  .join("\n")
              : "";
          if (resText) parts.push({ text: resText });
        }
      }
    }

    if (parts.length) contents.push({ role, parts });
  }

  // Google requires at least one user message.
  if (contents.length === 0) {
    contents.push({ role: "user", parts: [{ text: "Hello" }] });
  }

  const googleBody: Record<string, unknown> = { contents };

  // System instruction
  const sysText = extractSystemText(body.system);
  if (sysText) {
    googleBody.systemInstruction = { parts: [{ text: sysText }] };
  }

  // Generation config
  const generationConfig: Record<string, unknown> = {};
  if (body.max_tokens != null) generationConfig.maxOutputTokens = body.max_tokens;
  if (body.temperature != null) generationConfig.temperature = body.temperature;
  if (body.top_p != null) generationConfig.topP = body.top_p;
  if (Array.isArray(body.stop_sequences) && body.stop_sequences.length) {
    generationConfig.stopSequences = body.stop_sequences;
  }
  if (Object.keys(generationConfig).length > 0) {
    googleBody.generationConfig = generationConfig;
  }

  return googleBody;
}

// ── Shared helpers for streaming translation ────────────────────────────────

interface ParsedOpenAIEvent {
  text: string;
  finishReason: string | null;
  toolCalls: Array<{
    index: number;
    id?: string;
    name?: string;
    arguments: string;
  }>;
}

function streamingHeaders(): Record<string, string> {
  return {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  };
}

function emptyAnthropicMessage(modelId: string): Record<string, unknown> {
  return {
    id: `msg_${Date.now()}`,
    type: "message",
    role: "assistant",
    model: modelId,
    content: [],
    stop_reason: "end_turn",
    stop_sequence: null,
    usage: { input_tokens: 0, output_tokens: 0 },
  };
}

function anthropicStartEvents(msgId: string, modelId: string): string {
  return (
    `event: message_start\ndata: ${JSON.stringify({
      type: "message_start",
      message: {
        id: msgId,
        type: "message",
        role: "assistant",
        model: modelId,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    })}\n\n` +
    `event: content_block_start\ndata: ${JSON.stringify({
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    })}\n\n`
  );
}

function anthropicTextDelta(text: string): string {
  return `event: content_block_delta\ndata: ${JSON.stringify({
    type: "content_block_delta",
    index: 0,
    delta: { type: "text_delta", text },
  })}\n\n`;
}

function anthropicToolStart(index: number, id: string, name: string): string {
  return `event: content_block_start\ndata: ${JSON.stringify({
    type: "content_block_start",
    index,
    content_block: { type: "tool_use", id, name, input: {} },
  })}\n\n`;
}

function anthropicToolInputDelta(index: number, partialJson: string): string {
  return `event: content_block_delta\ndata: ${JSON.stringify({
    type: "content_block_delta",
    index,
    delta: { type: "input_json_delta", partial_json: partialJson },
  })}\n\n`;
}

function anthropicBlockStop(index: number): string {
  return `event: content_block_stop\ndata: ${JSON.stringify({
    type: "content_block_stop",
    index,
  })}\n\n`;
}

function anthropicEndEvents(stopReason: string): string {
  return (
    `event: message_delta\ndata: ${JSON.stringify({
      type: "message_delta",
      delta: { stop_reason: stopReason, stop_sequence: null },
      usage: { output_tokens: 0 },
    })}\n\n` +
    `event: message_stop\ndata: ${JSON.stringify({
      type: "message_stop",
    })}\n\n`
  );
}

function mapFinishReason(finish: string | null | undefined): string {
  switch (finish) {
    case "tool_calls":
    case "function_call":
      return "tool_use";
    case "length":
    case "MAX_TOKENS":
      return "max_tokens";
    case "content_filter":
      return "refusal";
    default:
      return "end_turn";
  }
}

/** Split a raw SSE buffer into complete events, keeping the partial tail. */
function extractSSEEvents(buffer: string): { events: string[]; rest: string } {
  const events: string[] = [];
  let idx = 0;
  for (;;) {
    const sep = buffer.indexOf("\n\n", idx);
    if (sep < 0) break;
    events.push(buffer.slice(idx, sep));
    idx = sep + 2;
  }
  return { events, rest: buffer.slice(idx) };
}

/** Split a Google stream buffer into complete JSON objects, string-aware
 *  (so braces inside string values are not miscounted). */
function extractJSONObjects(
  buffer: string
): { objects: string[]; rest: string } {
  const objects: string[] = [];
  let idx = 0;
  while (idx < buffer.length) {
    const start = buffer.indexOf("{", idx);
    if (start < 0) break;
    let braceCount = 0;
    let inString = false;
    let escaped = false;
    let end = -1;
    for (let i = start; i < buffer.length; i++) {
      const c = buffer[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (c === "\\") escaped = true;
        else if (c === '"') inString = false;
      } else if (c === '"') {
        inString = true;
      } else if (c === "{") {
        braceCount++;
      } else if (c === "}") {
        braceCount--;
        if (braceCount === 0) {
          end = i + 1;
          break;
        }
      }
    }
    if (end < 0) break;
    objects.push(buffer.slice(start, end));
    idx = end;
  }
  return { objects, rest: buffer.slice(idx) };
}

/** Parse a single OpenAI SSE event block (may contain event:/data: lines). */
function parseOpenAIEvent(block: string): ParsedOpenAIEvent {
  const dataLines = block.split("\n").filter((l) => l.startsWith("data:"));
  const payload = dataLines.map((l) => l.slice(5).trim()).join("\n");
  if (!payload || payload === "[DONE]") {
    return { text: "", finishReason: null, toolCalls: [] };
  }

  try {
    const chunk = JSON.parse(payload) as {
      choices?: Array<{
        delta?: {
          content?: string | null;
          reasoning_content?: string | null;
          reasoning?: string | null;
          tool_calls?: Array<{
            index?: number;
            id?: string;
            function?: { name?: string; arguments?: string };
          }>;
        };
        message?: {
          content?: string | null;
          tool_calls?: Array<{
            id?: string;
            function?: { name?: string; arguments?: string };
          }>;
        };
        finish_reason?: string | null;
      }>;
    };

    const choice = chunk.choices?.[0];
    if (!choice) return { text: "", finishReason: null, toolCalls: [] };

    const delta = choice.delta;
    const text =
      (typeof delta?.content === "string" ? delta.content : "") ||
      (typeof choice.message?.content === "string"
        ? choice.message.content
        : "");

    const toolCalls: ParsedOpenAIEvent["toolCalls"] = [];
    for (const tc of delta?.tool_calls ?? []) {
      if (!tc) continue;
      toolCalls.push({
        index: tc.index ?? 0,
        id: typeof tc.id === "string" ? tc.id : undefined,
        name:
          typeof tc.function?.name === "string"
            ? tc.function.name
            : undefined,
        arguments:
          typeof tc.function?.arguments === "string"
            ? tc.function.arguments
            : "",
      });
    }
    // Non-streaming message shape (some providers return a full completion
    // even inside a "streaming" request).
    for (const [i, tc] of (choice.message?.tool_calls ?? []).entries()) {
      toolCalls.push({
        index: i,
        id: tc.id,
        name:
          typeof tc.function?.name === "string" ? tc.function.name : undefined,
        arguments:
          typeof tc.function?.arguments === "string"
            ? tc.function.arguments
            : "",
      });
    }

    return {
      text,
      finishReason: choice.finish_reason ?? null,
      toolCalls,
    };
  } catch {
    // Invalid JSON chunk — skip rather than fail the whole stream.
    return { text: "", finishReason: null, toolCalls: [] };
  }
}

/** Parse a full (non-streaming) OpenAI JSON completion object. */
function parseRawJSONChunk(objStr: string): ParsedOpenAIEvent {
  try {
    const chunk = JSON.parse(objStr) as {
      choices?: Array<{
        message?: {
          content?: string | null;
          tool_calls?: Array<{
            id?: string;
            function?: { name?: string; arguments?: string };
          }>;
        };
        finish_reason?: string | null;
      }>;
    };
    const choice = chunk.choices?.[0];
    if (!choice) return { text: "", finishReason: null, toolCalls: [] };
    const toolCalls: ParsedOpenAIEvent["toolCalls"] = [];
    for (const [i, tc] of (choice.message?.tool_calls ?? []).entries()) {
      toolCalls.push({
        index: i,
        id: tc.id,
        name:
          typeof tc.function?.name === "string" ? tc.function.name : undefined,
        arguments:
          typeof tc.function?.arguments === "string"
            ? tc.function.arguments
            : "",
      });
    }
    return {
      text:
        typeof choice.message?.content === "string"
          ? choice.message.content
          : "",
      finishReason: choice.finish_reason ?? null,
      toolCalls,
    };
  } catch {
    return { text: "", finishReason: null, toolCalls: [] };
  }
}

// ── Google response → Anthropic Messages format ─────────────────────────────

export async function translateGoogleResponseToAnthropic(
  upstream: Response,
  wantsStream: boolean,
  modelId: string
): Promise<CoreResponse> {
  if (upstream.status !== 200) {
    // Pass through error as-is, wrapped in Anthropic error shape.
    const errText = await safeText(upstream);
    return {
      status: upstream.status,
      headers: { "Content-Type": "application/json" },
      jsonBody: {
        type: "error",
        error: { type: "api_error", message: errText },
      },
    };
  }

  if (wantsStream) {
    return translateGoogleStreamToAnthropic(upstream, modelId);
  }

  // Non-streaming Google response
  const googleResp = (await upstream.json()) as {
    candidates?: Array<{
      content?: { parts?: Array<{ text?: string }> };
      finishReason?: string;
    }>;
    usageMetadata?: {
      promptTokenCount?: number;
      candidatesTokenCount?: number;
    };
  };

  const candidate = googleResp.candidates?.[0];
  const text =
    candidate?.content?.parts?.map((p) => p.text ?? "").join("") ?? "";

  return {
    status: 200,
    headers: { "Content-Type": "application/json" },
    jsonBody: {
      id: `msg_${Date.now()}`,
      type: "message",
      role: "assistant",
      model: modelId,
      content: [{ type: "text", text }],
      stop_reason: mapFinishReason(candidate?.finishReason ?? "end_turn"),
      stop_sequence: null,
      usage: {
        input_tokens: googleResp.usageMetadata?.promptTokenCount ?? 0,
        output_tokens: googleResp.usageMetadata?.candidatesTokenCount ?? 0,
      },
    },
  };
}

export function translateGoogleStreamToAnthropic(
  upstream: Response,
  modelId: string
): CoreResponse {
  const reader = upstream.body?.getReader();
  if (!reader) {
    return {
      status: 200,
      headers: { "Content-Type": "application/json" },
      jsonBody: emptyAnthropicMessage(modelId),
    };
  }

  const msgId = `msg_${Date.now()}`;
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();

  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();

  let buffer = "";
  let firstTokenLogged = false;
  const startedAt = Date.now();

  (async () => {
    try {
      await writer.write(encoder.encode(anthropicStartEvents(msgId, modelId)));

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        const { objects, rest } = extractJSONObjects(buffer);
        buffer = rest;

        for (const objStr of objects) {
          let obj: {
            candidates?: Array<{
              content?: { parts?: Array<{ text?: string }> };
            }>;
          };
          try {
            obj = JSON.parse(objStr) as typeof obj;
          } catch {
            continue; // skip malformed chunks
          }
          const text =
            obj.candidates?.[0]?.content?.parts
              ?.map((p) => p.text ?? "")
              .join("") ?? "";
          if (text) {
            if (!firstTokenLogged) {
              firstTokenLogged = true;
              debug(`google first token after ${Date.now() - startedAt}ms`);
            }
            debug(`google chunk: ${JSON.stringify(text)}`);
            await writer.write(encoder.encode(anthropicTextDelta(text)));
          }
        }
      }

      // Flush any remaining buffer.
      if (buffer.trim()) {
        const { objects } = extractJSONObjects(buffer);
        for (const objStr of objects) {
          try {
            const obj = JSON.parse(objStr) as {
              candidates?: Array<{
                content?: { parts?: Array<{ text?: string }> };
              }>;
            };
            const text =
              obj.candidates?.[0]?.content?.parts
                ?.map((p) => p.text ?? "")
                .join("") ?? "";
            if (text)
              await writer.write(encoder.encode(anthropicTextDelta(text)));
          } catch {
            // skip malformed chunks
          }
        }
      }

      await writer.write(encoder.encode(anthropicBlockStop(0)));
      await writer.write(encoder.encode(anthropicEndEvents("end_turn")));
      await writer.close();
      debug(`google stream closed after ${Date.now() - startedAt}ms`);
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error("[gateway] translateGoogleStreamToAnthropic error:", err);
      try {
        await reader.cancel();
      } catch {
        /* reader already closed */
      }
      try {
        await writer.abort(err);
      } catch {
        /* writer already closed */
      }
    }
  })();

  return {
    status: 200,
    headers: streamingHeaders(),
    streamBody: readable,
  };
}

export async function translateResponseToAnthropic(
  upstream: Response,
  wantsStream: boolean,
  modelId: string
): Promise<CoreResponse> {
  if (upstream.status !== 200) {
    return relay(upstream, wantsStream);
  }

  if (wantsStream) {
    return translateStreamToAnthropic(upstream, modelId);
  }

  // Non-streaming: read the full OpenAI response and convert.
  const openai = (await upstream.json()) as {
    choices?: Array<{
      message?: {
        role?: string;
        content?: string | null;
        tool_calls?: Array<{
          id?: string;
          function?: { name?: string; arguments?: string };
        }>;
      };
      finish_reason?: string;
    }>;
    usage?: { prompt_tokens?: number; completion_tokens?: number };
  };

  const choice = openai.choices?.[0];
  const content: Array<Record<string, unknown>> = [];
  const text = choice?.message?.content ?? "";
  if (text) content.push({ type: "text", text });
  for (const tc of choice?.message?.tool_calls ?? []) {
    let input: unknown = {};
    try {
      input = JSON.parse(tc.function?.arguments ?? "{}");
    } catch {
      // malformed arguments → pass through as-is
    }
    content.push({
      type: "tool_use",
      id: tc.id ?? "",
      name: tc.function?.name ?? "",
      input,
    });
  }

  const anthropicBody = {
    id: `msg_${Date.now()}`,
    type: "message",
    role: "assistant",
    model: modelId,
    content,
    stop_reason: mapFinishReason(choice?.finish_reason),
    stop_sequence: null,
    usage: {
      input_tokens: openai.usage?.prompt_tokens ?? 0,
      output_tokens: openai.usage?.completion_tokens ?? 0,
    },
  };

  return {
    status: 200,
    headers: { "Content-Type": "application/json" },
    jsonBody: anthropicBody,
  };
}

export function translateStreamToAnthropic(
  upstream: Response,
  modelId: string
): CoreResponse {
  const reader = upstream.body?.getReader();
  if (!reader) {
    return {
      status: 200,
      headers: { "Content-Type": "application/json" },
      jsonBody: emptyAnthropicMessage(modelId),
    };
  }

  const msgId = `msg_${Date.now()}`;
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();

  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();

  let buffer = "";
  let firstTokenLogged = false;
  let lastFinishReason: string | null = null;
  const startedAt = Date.now();

  (async () => {
    try {
      await writer.write(encoder.encode(anthropicStartEvents(msgId, modelId)));

      // Accumulate OpenAI delta.tool_calls → Anthropic tool_use blocks.
      // The text block is index 0; each tool_use block gets the next index.
      const toolCalls = new Map<
        number,
        { id: string; name: string; blockIndex: number; started: boolean }
      >();
      let nextBlockIndex = 1;

      const handleParsed = async (parsed: ParsedOpenAIEvent): Promise<void> => {
        if (parsed.finishReason) lastFinishReason = parsed.finishReason;

        if (parsed.text) {
          if (!firstTokenLogged) {
            firstTokenLogged = true;
            debug(`first token after ${Date.now() - startedAt}ms`);
          }
          debug(`chunk: ${JSON.stringify(parsed.text)}`);
          await writer.write(encoder.encode(anthropicTextDelta(parsed.text)));
        }

        for (const tc of parsed.toolCalls) {
          let cur = toolCalls.get(tc.index);
          if (!cur) {
            cur = {
              id: tc.id ?? `call_${msgId}_${tc.index}`,
              name: tc.name ?? "",
              blockIndex: nextBlockIndex++,
              started: false,
            };
            toolCalls.set(tc.index, cur);
          }
          if (tc.id) cur.id = tc.id;
          if (tc.name) cur.name = tc.name;
          if (!cur.started && cur.name) {
            cur.started = true;
            debug(`tool_use start: ${cur.name}`);
            await writer.write(
              encoder.encode(anthropicToolStart(cur.blockIndex, cur.id, cur.name))
            );
          }
          if (cur.started && tc.arguments) {
            await writer.write(
              encoder.encode(
                anthropicToolInputDelta(cur.blockIndex, tc.arguments)
              )
            );
          }
        }
      };

      const handleEvent = async (evt: string): Promise<void> => {
        await handleParsed(parseOpenAIEvent(evt));
      };

      const handleRawJSON = async (objStr: string): Promise<void> => {
        await handleParsed(parseRawJSONChunk(objStr));
      };

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");

        const { events, rest } = extractSSEEvents(buffer);
        buffer = rest;
        for (const evt of events) await handleEvent(evt);

        // Some providers answer a "streaming" request with a single raw JSON
        // completion (no SSE frames). Detect and translate it so we never
        // return an empty response.
        if (events.length === 0) {
          const { objects, rest: rest2 } = extractJSONObjects(buffer);
          if (objects.length) {
            buffer = rest2;
            for (const objStr of objects) await handleRawJSON(objStr);
          }
        }
      }

      // Flush any remaining buffer (upstream closed without a trailing blank line).
      if (buffer.trim()) {
        const { events } = extractSSEEvents(buffer + "\n\n");
        if (events.length) {
          for (const evt of events) await handleEvent(evt);
        } else {
          const { objects } = extractJSONObjects(buffer);
          for (const objStr of objects) await handleRawJSON(objStr);
        }
      }

      // Close blocks in order: text block (0) then each tool-use block.
      await writer.write(encoder.encode(anthropicBlockStop(0)));
      for (const cur of toolCalls.values()) {
        if (cur.started) {
          await writer.write(encoder.encode(anthropicBlockStop(cur.blockIndex)));
        }
      }

      await writer.write(
        encoder.encode(anthropicEndEvents(mapFinishReason(lastFinishReason)))
      );
      await writer.close();
      debug(
        `stream closed after ${Date.now() - startedAt}ms (finish=${lastFinishReason})`
      );
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error("[gateway] translateStreamToAnthropic error:", err);
      try {
        await reader.cancel();
      } catch {
        /* reader already closed */
      }
      try {
        await writer.abort(err);
      } catch {
        /* writer already closed */
      }
    }
  })();

  return {
    status: 200,
    headers: streamingHeaders(),
    streamBody: readable,
  };
}


// Normalize a saved model id for the /v1/models listing so every Claude model
// shows up as "aip/<bare-id>" regardless of how it was stored (bare, or with an
// old "anthropic/" prefix). Non-Claude ids pass through unchanged. Routing is
// unaffected: resolveRoute strips the "aip/"/"anthropic/" prefix before the
// request goes upstream.
function displayModelId(modelId: string): string {
  const id = (modelId ?? "").trim();
  if (!id) return id;
  if (!/claude/i.test(id)) return id;
  const slash = id.indexOf("/");
  const bare = slash > 0 ? id.slice(slash + 1) : id;
  return `aip/${bare}`;
}

function matchEndpoint(path: string): string | null {
  const p = path.replace(/^v1\//, "").replace(/\/$/, "");
  if (p === "chat/completions") return "/chat/completions";
  if (p === "completions") return "/completions";
  if (p === "embeddings") return "/embeddings";
  if (p === "messages") return "/messages";
  return null;
}

function relay(upstream: Response, wantsStream: boolean): CoreResponse {
  const headers: Record<string, string> = {};
  upstream.headers.forEach((v, k) => {
    const lk = k.toLowerCase();
    if (HOP_BY_HOP.has(lk)) return;
    if (lk === "content-encoding" || lk === "content-length") return;
    headers[k] = v;
  });
  if (upstream.body && wantsStream) {
    // Guarantee SSE semantics so intermediary proxies/Nginx don't buffer and
    // so the client detects stream end correctly.
    if (!headers["Content-Type"]) headers["Content-Type"] = "text/event-stream";
    headers["Cache-Control"] = headers["Cache-Control"] ?? "no-cache, no-transform";
    headers["X-Accel-Buffering"] = "no";
  }
  return {
    status: upstream.status,
    statusText: upstream.statusText,
    headers,
    streamBody: upstream.body,
  };
}

async function safeText(res: Response): Promise<string> {
  try {
    const t = await res.text();
    return t.slice(0, 500);
  } catch {
    return `${res.status} ${res.statusText}`;
  }
}
