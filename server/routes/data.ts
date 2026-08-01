// /api/data — per-user KV store (frontend storage backend). Replaces the
// Vercel Node function api/data.ts.
import { Router } from "express";
import { handleData } from "../services/data-core.js";
import { handleCore } from "../middleware/requestAdapter.js";

export function dataRouter(): Router {
  const router = Router();
  router.all("*", handleCore(handleData, ""));
  return router;
}
