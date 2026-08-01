// Route registration. Mount order matters:
//   1. health/readiness probes (not rate limited)
//   2. static /uploads
//   3. API routes (proxy, gateway at /api/v1 and /v1, data, keys, upload)
//   4. SPA fallback happens later in app.ts (must come after all API routes)
import type { Express } from "express";
import { healthRouter } from "./health.js";
import { pingRouter } from "./ping.js";
import { proxyRouter } from "./proxy.js";
import { v1Router } from "./v1.js";
import { dataRouter } from "./data.js";
import { keysRouter } from "./keys.js";
import { uploadRouter, uploadsStatic } from "./upload.js";

export function registerRoutes(app: Express): void {
  app.use(healthRouter());

  app.use("/api", pingRouter());
  app.use("/uploads", uploadsStatic());

  app.use("/api/proxy", proxyRouter());
  app.use("/api/v1", v1Router());
  app.use("/v1", v1Router());

  app.use("/api/data", dataRouter());
  app.use("/api/keys", keysRouter());
  app.use("/api/upload", uploadRouter());
}
