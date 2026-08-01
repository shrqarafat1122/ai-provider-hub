// Logging helpers. Server log lines go to stdout (captured by PM2 into
// logs/pm2-out.log). The morgan middleware additionally writes access logs.
import fs from "node:fs";
import path from "node:path";
import { getConfig } from "../config/index.js";

export function ensureLogDir(): string {
  const dir = getConfig().logDir;
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {
    // Non-fatal — logging degrades to stdout only.
  }
  return dir;
}

/** Create an append stream for a log file under the configured log dir. */
export function openLogFile(name: string): fs.WriteStream | undefined {
  try {
    const dir = ensureLogDir();
    return fs.createWriteStream(path.join(dir, name), { flags: "a" });
  } catch {
    return undefined;
  }
}
