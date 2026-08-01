// Server entry point. Boots the HTTP server, tunes keep-alive/SSE-friendly
// timeouts, and wires up graceful shutdown for PM2 / SIGTERM / SIGINT.
//
//   npm run build:server   → tsc -p tsconfig.server.json → dist-server/
//   npm start              → node dist-server/server.js
import { createServer } from "node:http";
import { createApp } from "./app.js";
import { getConfig } from "./config/index.js";

const config = getConfig();
const app = createApp();
const server = createServer(app);

// Long-lived connections: SSE / streaming chat completions stay open, and the
// keep-alive socket must not be reaped before the next request arrives.
server.keepAliveTimeout = config.keepAliveTimeoutMs;
server.headersTimeout = config.headersTimeoutMs;
server.requestTimeout = config.requestTimeoutMs;

server.listen(config.port, config.host, () => {
  console.log(
    `[server] AI Provider Hub listening on http://${config.host}:${config.port} (${config.nodeEnv})`
  );
  console.log(`[server] Frontend dist: ${config.frontendDist}`);
});

let shuttingDown = false;

function shutdown(signal: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[server] ${signal} received — shutting down gracefully…`);

  // Stop accepting new connections; the callback fires once all in-flight
  // requests (including long SSE streams) have finished.
  server.close((err) => {
    console.log("[server] HTTP server closed.");
    process.exit(err ? 1 : 0);
  });

  // Close idle keep-alive sockets right away so we don't wait on them.
  server.closeIdleConnections?.();

  // If anything is still running after the grace period, force-close it.
  const force = setTimeout(() => {
    console.error(
      "[server] Grace period elapsed — forcing close of remaining connections."
    );
    server.closeAllConnections?.();
  }, config.graceShutdownMs);
  force.unref();
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

process.on("unhandledRejection", (reason) => {
  console.error("[server] unhandledRejection:", reason);
});
process.on("uncaughtException", (err) => {
  console.error("[server] uncaughtException:", err);
});
