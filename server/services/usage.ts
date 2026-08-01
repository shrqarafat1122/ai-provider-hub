// Best-effort usage counter. Appends to users/{uid}/kv/gatewayUsage. Never
// blocks or fails the request.
import { readKV, writeKV } from "./kv.js";

export async function recordUsage(
  uid: string,
  providerId: string,
  modelId: string,
  nowMs: number
): Promise<void> {
  const KEY = "gatewayUsage";
  const list = await readKV<
    Array<{ providerId: string; modelId: string; at: number }>
  >(uid, KEY, []);
  list.push({ providerId, modelId, at: nowMs });
  // Keep the last 500 entries to bound document size.
  const trimmed = list.slice(-500);
  await writeKV(uid, KEY, trimmed, nowMs);
}
