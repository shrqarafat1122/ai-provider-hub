// CORS middleware. The web app is same-origin, but the /v1 and /api/v1 gateway
// is consumed by external tools (OpenAI SDK, Claude Desktop) from other
// origins, and the /api/proxy endpoint is hit from the browser. Defaults to
// allowing any origin; restrict with CORS_ORIGIN in production if desired.
import cors from "cors";
import { getConfig } from "../config/index.js";

export function corsMiddleware() {
  return cors({
    origin: getConfig().corsOrigin,
    methods: ["GET", "POST", "PUT", "DELETE", "HEAD", "OPTIONS", "PATCH"],
    allowedHeaders: [
      "Content-Type",
      "Authorization",
      "x-provider-key",
      "x-provider-cookie",
      "x-api-key",
      "anthropic-version",
      "anthropic-beta",
      "OpenAI-Organization",
      "Range",
    ],
    exposedHeaders: [
      "Content-Length",
      "Content-Range",
      "X-RateLimit-Limit",
      "X-RateLimit-Remaining",
    ],
    credentials: false,
    maxAge: 86_400,
  });
}
