// Minimal ping endpoint (was api/ping.ts on Vercel).
import { Router } from "express";

export function pingRouter(): Router {
  const router = Router();
  router.all("/ping", (_req, res) => {
    res.status(200).json({ ok: true, at: "api/ping" });
  });
  return router;
}
