// Adapts the runtime-agnostic core handlers (services/*-core) into Express
// route handlers. Each core handler receives a CoreRequest (built from the
// Express req) and returns a CoreResponse that is streamed back.
import type { Request, Response, NextFunction } from "express";
import { toCoreRequest, sendCoreResponse, sendError } from "../utils/node-adapter.js";
import type { CoreRequest, CoreResponse } from "../utils/http.js";

export type CoreHandler = (
  req: CoreRequest,
  nowMs: number
) => Promise<CoreResponse>;

export function handleCore(
  handler: CoreHandler,
  subPath: string | ((req: Request) => string)
): (req: Request, res: Response, next: NextFunction) => void {
  return async (req, res, next) => {
    try {
      const url = new URL(req.originalUrl, "http://localhost");
      const path =
        typeof subPath === "function" ? subPath(req) : subPath;
      const core = toCoreRequest(req, path, url.searchParams);
      const result = await handler(core, Date.now());
      await sendCoreResponse(res, result);
    } catch (err) {
      sendError(res, err);
    }
  };
}
