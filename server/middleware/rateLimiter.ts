// Rate limiting via express-rate-limit. Two tiers:
//   /api  — user-facing endpoints (data, keys, proxy, upload, ping)
//   /v1   — external OpenAI-compatible gateway, budget keyed by the gateway
//           API key so many consumers can share one IP.
import { rateLimit } from "express-rate-limit";
import type { Request } from "express";
import { getConfig } from "../config/index.js";

export function apiRateLimiter() {
  const c = getConfig();
  return rateLimit({
    windowMs: c.rateLimitWindowMs,
    limit: c.rateLimitMax,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    validate: false,
    message: { error: "Too many requests. Please slow down and try again." },
  });
}

export function gatewayRateLimiter() {
  const c = getConfig();
  return rateLimit({
    windowMs: c.rateLimitGatewayWindowMs,
    limit: c.rateLimitGatewayMax,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    validate: false,
    message: {
      error: "Too many gateway requests. Please slow down and try again.",
    },
    // Scope the budget per gateway API key (fall back to IP).
    keyGenerator: (req: Request) => {
      const auth = req.headers["authorization"];
      const token = Array.isArray(auth) ? auth[0] : auth;
      if (token) return token;
      return req.ip ?? "unknown";
    },
  });
}
