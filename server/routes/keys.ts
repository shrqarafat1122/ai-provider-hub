// /api/keys — gateway "ah-…" key management. Replaces the Vercel Node
// function api/keys.ts.
import { Router } from "express";
import { handleKeys } from "../services/keys-core.js";
import { handleCore } from "../middleware/requestAdapter.js";

export function keysRouter(): Router {
  const router = Router();
  router.all("*", handleCore(handleKeys, ""));
  return router;
}
