// /api/v1/:path* and /v1/:path* — the OpenAI-compatible gateway the user calls
// with their own "ah-…" key. Replaces the Vercel Node functions api/v1.ts plus
// the vercel.json rewrites that mapped /v1/* → /api/v1. Both URL prefixes are
// served here so Claude Desktop / OpenAI SDK clients keep working unchanged.
import { Router } from "express";
import { handleGateway } from "../services/gateway-core.js";
import { toCoreRequest, sendCoreResponse, sendError } from "../utils/node-adapter.js";

export function v1Router(): Router {
  const router = Router();

  router.all("*", async (req, res) => {
    try {
      const url = new URL(req.originalUrl, "http://localhost");
      // Sub-path (e.g. "chat/completions") from the real URL or ?__p=.
      let subPath = url.searchParams.get("__p") ?? "";
      if (!subPath) {
        subPath = url.pathname
          .replace(/^\/api\/v1\/?/, "")
          .replace(/^\/v1\/?/, "");
      }
      const core = toCoreRequest(req, subPath, url.searchParams);
      const result = await handleGateway(core, Date.now());
      await sendCoreResponse(res, result);
    } catch (err) {
      sendError(res, err);
    }
  });

  return router;
}
