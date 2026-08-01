// Server-wide constants shared across routes, providers, and services.

// Known hosted provider base URLs used by the browser proxy (/api/proxy).
// Mirrors the old api/proxy.ts TARGETS map.
export const TARGETS: Record<string, string> = {
  openai: "https://api.openai.com",
  nvidia: "https://integrate.api.nvidia.com",
  anthropic: "https://api.anthropic.com",
  openrouter: "https://openrouter.ai",
  google: "https://generativelanguage.googleapis.com",
};

// Headers that must never be forwarded across a proxy boundary.
export const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "transfer-encoding",
  "te",
  "trailer",
  "upgrade",
  "proxy-authorization",
  "proxy-authenticate",
]);

// Known hosted provider base URLs (with /v1) used by the gateway (/api/v1)
// when a connected provider only stored its provider `key` without a full
// baseURL. Mirrors the old api/_lib/upstreams.ts PROVIDER_BASE map.
export const PROVIDER_BASE: Record<string, string> = {
  openai: "https://api.openai.com/v1",
  nvidia: "https://integrate.api.nvidia.com/v1",
  anthropic: "https://api.anthropic.com/v1",
  openrouter: "https://openrouter.ai/api/v1",
  google: "https://generativelanguage.googleapis.com/v1",
};
