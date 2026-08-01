// Security middleware — Helmet with a CSP tuned for the Vite-built React app,
// Google Fonts, and SSE streaming. Applied only to the Express server
// (production); the Vite dev server has its own middleware stack.
import helmet from "helmet";
import { getConfig } from "../config/index.js";

export function security() {
  const isProd = getConfig().isProd;

  return helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        // Vite/React inject inline styles; Google Fonts stylesheet comes from
        // fonts.googleapis.com.
        styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
        fontSrc: ["'self'", "https://fonts.gstatic.com", "data:"],
        imgSrc: ["'self'", "data:", "blob:"],
        // The app talks to its own origin; gateways/providers are proxied
        // server-side so only https: is needed for any external calls.
        connectSrc: ["'self'", "https:", "wss:"],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        frameAncestors: ["'none'"],
        ...(isProd ? { upgradeInsecureRequests: [] } : {}),
      },
    },
    // The app is a proxy/gateway — it must be embeddable and shared across
    // origins without COEP/ORP friction.
    crossOriginEmbedderPolicy: false,
    crossOriginResourcePolicy: false,
  });
}
