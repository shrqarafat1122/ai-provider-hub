// /api/upload — multipart file upload via multer. Files land in the configured
// upload dir (server/uploads by default) and are served back at /uploads/....
// Image attachments in chat are base64 data-URLs, so the UI does not depend on
// this endpoint — it exists so multipart uploads are supported server-side.
import { Router } from "express";
import express from "express";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import multer from "multer";
import { getConfig } from "../config/index.js";

export function uploadRouter(): Router {
  const config = getConfig();
  fs.mkdirSync(config.uploadDir, { recursive: true });

  const storage = multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, config.uploadDir),
    filename: (_req, file, cb) => {
      const ext = path.extname(file.originalname || "").slice(0, 10);
      cb(null, `${Date.now()}-${crypto.randomBytes(8).toString("hex")}${ext}`);
    },
  });

  const upload = multer({
    storage,
    limits: { fileSize: config.uploadMaxBytes, files: 10 },
  });

  const router = Router();
  router.post("/", upload.array("files", 10), (req, res) => {
    const files = (req.files ?? []) as Express.Multer.File[];
    if (!files.length) {
      res
        .status(400)
        .json({ error: "No files uploaded. Use multipart field `files`." });
      return;
    }
    res.status(201).json({
      files: files.map((f) => ({
        filename: f.filename,
        originalname: f.originalname,
        size: f.size,
        mimeType: f.mimetype,
        url: `/uploads/${f.filename}`,
      })),
    });
  });

  return router;
}

/** Static file serving for previously uploaded files. */
export function uploadsStatic() {
  const config = getConfig();
  fs.mkdirSync(config.uploadDir, { recursive: true });
  return express.static(config.uploadDir, { maxAge: "7d" });
}
