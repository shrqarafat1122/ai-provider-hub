// Central configuration. Loads .env via dotenv (values are read lazily, so
// importing this module early in server.ts guarantees env vars are available
// to every service). A module-level singleton means the config is parsed once
// and reused across middleware, routes, and services.
import "dotenv/config";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export interface ServerConfig {
  nodeEnv: string;
  isProd: boolean;
  host: string;
  port: number;
  trustProxy: boolean | number | string;
  corsOrigin: boolean | string | string[];
  rateLimitWindowMs: number;
  rateLimitMax: number;
  rateLimitGatewayWindowMs: number;
  rateLimitGatewayMax: number;
  frontendDist: string;
  uploadDir: string;
  uploadMaxBytes: number;
  logDir: string;
  morganFormat: string;
  keepAliveTimeoutMs: number;
  headersTimeoutMs: number;
  requestTimeoutMs: number;
  graceShutdownMs: number;
}

function parseIntOr(raw: string | undefined, fallback: number): number {
  const n = Number.parseInt(raw ?? "", 10);
  return Number.isFinite(n) ? n : fallback;
}

function parseTrustProxy(
  raw: string | undefined,
  isProd: boolean
): boolean | number | string {
  if (raw === undefined || raw === "") return isProd ? true : false;
  if (raw === "true") return true;
  if (raw === "false") return false;
  const n = Number(raw);
  if (Number.isInteger(n)) return n;
  return raw;
}

function parseCorsOrigin(
  raw: string | undefined
): boolean | string | string[] {
  if (!raw || raw === "*") return "*";
  const parts = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!parts.length) return "*";
  return parts.length === 1 ? parts[0] : parts;
}

export function loadConfig(): ServerConfig {
  const isProd = process.env.NODE_ENV === "production";
  // The compiled server lives in dist-server/, so the project root is two
  // levels up from this file in both source (server/config) and build output.
  const projectRoot = path.resolve(__dirname, "../..");
  return {
    nodeEnv: process.env.NODE_ENV ?? "development",
    isProd,
    host: process.env.HOST ?? "0.0.0.0",
    port: parseIntOr(process.env.PORT, 3000),
    trustProxy: parseTrustProxy(process.env.TRUST_PROXY, isProd),
    corsOrigin: parseCorsOrigin(process.env.CORS_ORIGIN),
    rateLimitWindowMs: parseIntOr(process.env.RATE_LIMIT_WINDOW_MS, 60_000),
    rateLimitMax: parseIntOr(process.env.RATE_LIMIT_MAX, 120),
    rateLimitGatewayWindowMs: parseIntOr(
      process.env.RATE_LIMIT_GATEWAY_WINDOW_MS,
      60_000
    ),
    rateLimitGatewayMax: parseIntOr(process.env.RATE_LIMIT_GATEWAY_MAX, 300),
    frontendDist: path.resolve(
      projectRoot,
      process.env.FRONTEND_DIST ?? "dist"
    ),
    uploadDir: path.resolve(
      projectRoot,
      process.env.UPLOAD_DIR ?? "server/uploads"
    ),
    uploadMaxBytes: parseIntOr(process.env.UPLOAD_MAX_BYTES, 50 * 1024 * 1024),
    logDir: path.resolve(projectRoot, process.env.LOG_DIR ?? "logs"),
    morganFormat:
      process.env.MORGAN_FORMAT ?? (isProd ? "combined" : "dev"),
    keepAliveTimeoutMs: parseIntOr(process.env.KEEP_ALIVE_TIMEOUT_MS, 65_000),
    headersTimeoutMs: parseIntOr(process.env.HEADERS_TIMEOUT_MS, 66_000),
    requestTimeoutMs: parseIntOr(process.env.REQUEST_TIMEOUT_MS, 600_000),
    graceShutdownMs: parseIntOr(process.env.GRACE_SHUTDOWN_MS, 30_000),
  };
}

let _config: ServerConfig | undefined;

export function getConfig(): ServerConfig {
  if (!_config) _config = loadConfig();
  return _config;
}
