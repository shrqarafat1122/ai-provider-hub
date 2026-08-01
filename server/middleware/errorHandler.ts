// Final 404 + error handling. Route handlers that read their own body call
// sendError directly (preserving the original debug-visible 500s); this
// middleware catches anything else (multer, body-parsing, uncaught async
// errors that bubble up through next()).
import type { NextFunction, Request, Response } from "express";
import multer from "multer";
import { getConfig } from "../config/index.js";

export function notFound(req: Request, res: Response): void {
  const isApi =
    req.path.startsWith("/api/") ||
    req.path.startsWith("/v1/") ||
    req.path.startsWith("/uploads/");
  if (isApi) {
    res.status(404).json({ error: "Not found." });
    return;
  }
  res.status(404).json({ error: "Not found." });
}

export function errorHandler(
  err: unknown,
  req: Request,
  res: Response,
  next: NextFunction
): void {
  if (res.headersSent) {
    next(err);
    return;
  }

  if (err instanceof multer.MulterError) {
    const message =
      err.code === "LIMIT_FILE_SIZE"
        ? `File too large. Max upload size is ${Math.round(
            getConfig().uploadMaxBytes / (1024 * 1024)
          )} MB.`
        : `Upload error: ${err.code}`;
    res.status(400).json({ error: message });
    return;
  }

  const anyErr = err as { status?: number; statusCode?: number; message?: string };
  const status = anyErr?.status ?? anyErr?.statusCode ?? 500;
  const message = anyErr?.message ?? "Internal server error.";

  // Log the real error server-side, but only expose details on 4xx.
  console.error(`[error] ${req.method} ${req.originalUrl}`, err);
  res
    .status(status)
    .json({ error: status >= 500 ? "Internal server error." : message });
}
