// Health and readiness probes for load balancers / uptime monitors / Nginx.
//   GET /health → process is up (200)
//   GET /ready  → process up AND Firebase is reachable (200) or not (503)
import { Router } from "express";
import { getDb } from "../services/firebase-admin.js";

export function healthRouter(): Router {
  const router = Router();

  router.get("/health", (_req, res) => {
    res.status(200).json({
      status: "ok",
      uptime: process.uptime(),
      at: new Date().toISOString(),
    });
  });

  router.get("/ready", async (_req, res) => {
    try {
      // Cheap Firestore round-trip (no writes, doc doesn't exist) proves the
      // Admin SDK is initialized and the backend is reachable.
      await getDb().collection("__healthcheck").doc("ping").get();
      res.status(200).json({
        status: "ready",
        firebase: "ok",
        at: new Date().toISOString(),
      });
    } catch (err) {
      res.status(503).json({
        status: "not-ready",
        firebase: "error",
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  return router;
}
