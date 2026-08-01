// Express application factory. Creates the app with middleware, routes,
// frontend static serving, and the SPA fallback — everything the single
// production server needs (replaces Vercel serverless functions + rewrites).
import express from "express";
import fs from "node:fs";
import path from "node:path";
import { getConfig, type ServerConfig } from "./config/index.js";
import { applyMiddleware } from "./middleware/index.js";
import { registerRoutes } from "./routes/index.js";
import { notFound, errorHandler } from "./middleware/errorHandler.js";

export function createApp() {
  const config = getConfig();
  const app = express();

  app.disable("x-powered-by");
  app.set("env", config.nodeEnv);
  // Behind Nginx — required for req.ip (rate limiting) to see real client IPs.
  app.set("trust proxy", config.trustProxy);

  applyMiddleware(app);

  // Body handling: routes read the raw request body themselves (CoreRequest
  // adapter) so the proxy/gateway relay bodies upstream byte-for-byte. We do
  // NOT add express.json() — it would consume the stream being relayed.
  registerRoutes(app);

  serveFrontend(app, config);

  app.use(notFound);
  app.use(errorHandler);

  return app;
}

/** Serve the Vite production build (dist/) and fall back to index.html for SPA
 *  routes — mirrors Vercel's "everything else → index.html" rewrite. */
function serveFrontend(app: express.Express, config: ServerConfig): void {
  const dist = config.frontendDist;
  const indexPath = path.join(dist, "index.html");
  if (!fs.existsSync(indexPath)) {
    console.log(
      `[server] Frontend build not found at ${dist} — running in API-only mode.`
    );
    return;
  }

  app.use(
    express.static(dist, { index: false, maxAge: "1h", etag: true })
  );

  app.get("*", (req, res, next) => {
    const p = req.path;
    if (
      p.startsWith("/api/") ||
      p.startsWith("/v1/") ||
      p.startsWith("/uploads/") ||
      p.startsWith("/health") ||
      p.startsWith("/ready")
    ) {
      return next();
    }
    res.sendFile(indexPath);
  });
}
