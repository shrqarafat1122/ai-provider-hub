// /api/proxy/:provider/:path* — browser proxy to the target AI provider.
// Replaces the Vercel Edge function api/proxy.ts. URL scheme is unchanged:
//   /api/proxy/openai/v1/chat/completions
//   /api/proxy/custom/<path>?target=<upstream-base>
import { Router } from "express";
import { handleProxyRequest } from "../providers/proxy.js";
import { toCoreRequest, sendCoreResponse, sendError } from "../utils/node-adapter.js";

export function proxyRouter(): Router {
  const router = Router();

  router.all("*", async (req, res) => {
    try {
      const url = new URL(req.originalUrl, "http://localhost");
      // Path can come from the real URL or a legacy ?__p= rewrite param.
      let rawPath = url.searchParams.get("__p") ?? "";
      if (!rawPath) {
        const m = url.pathname.match(/^\/api\/proxy\/?(.*)$/);
        rawPath = m ? m[1] : "";
      }
      const query = new URLSearchParams(url.searchParams);
      const core = toCoreRequest(req, "", query);
      const result = await handleProxyRequest({ req: core, rawPath, query });
      await sendCoreResponse(res, result);
    } catch (err) {
      sendError(res, err);
    }
  });

  return router;
}
