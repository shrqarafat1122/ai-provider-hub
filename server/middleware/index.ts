// Middleware assembly — wires security, CORS, compression, logging, and rate
// limiting into the Express app in the correct order.
import type { Express } from "express";
import { security } from "./security.js";
import { corsMiddleware } from "./cors.js";
import { compress } from "./compress.js";
import { requestLogger } from "./requestLogger.js";
import { apiRateLimiter, gatewayRateLimiter } from "./rateLimiter.js";

export function applyMiddleware(app: Express): void {
  // Security headers + hardening.
  app.use(security());

  // CORS — must come before routes so preflight/OPTIONS is handled.
  app.use(corsMiddleware());

  // Compression — filters out SSE/multipart so streams aren't buffered.
  app.use(compress());

  // Request logging (morgan) — logs every request after routing.
  app.use(requestLogger());

  // Rate limiting. /api is user-facing; /v1 is the external OpenAI-compatible
  // gateway and gets its own (higher) budget keyed by the gateway API key.
  app.use("/api", apiRateLimiter());
  app.use("/v1", gatewayRateLimiter());
}
