// Node adapter — bridges a Node/Express (req, res) to the runtime-agnostic
// CoreRequest/CoreResponse. Used by the Express route handlers in server/routes
// and by the Vite dev middleware, so all the real logic lives in services/ and
// is shared between dev and production.
import type { IncomingMessage, ServerResponse } from "node:http";
import type { CoreRequest, CoreResponse } from "./http.js";

function readRawBody(req: IncomingMessage): Promise<Uint8Array<ArrayBuffer>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const buf = Buffer.concat(chunks);
      // Buffer is always backed by a real ArrayBuffer.
      resolve(
        new Uint8Array(buf.buffer as ArrayBuffer, buf.byteOffset, buf.byteLength)
      );
    });
    req.on("error", reject);
  });
}

/** Build a CoreRequest from a Node/Express request. `subPath` is the
 *  route-specific remainder (e.g. the gateway path after /api/v1). */
export function toCoreRequest(
  req: IncomingMessage,
  subPath: string,
  query: URLSearchParams
): CoreRequest {
  let rawPromise: Promise<Uint8Array<ArrayBuffer>> | undefined;
  const raw = () => (rawPromise ??= readRawBody(req));
  return {
    method: req.method ?? "GET",
    header: (name) => {
      const v = req.headers[name.toLowerCase()];
      return Array.isArray(v) ? v[0] : v;
    },
    rawHeaders: () => req.headers,
    query,
    subPath,
    async json<T>() {
      const bytes = await raw();
      const text = new TextDecoder().decode(bytes);
      return (text ? JSON.parse(text) : {}) as T;
    },
    rawBody: raw,
  };
}

/** Write a CoreResponse to a Node/Express response, streaming if needed. */
export async function sendCoreResponse(
  res: ServerResponse,
  core: CoreResponse
): Promise<void> {
  res.statusCode = core.status;
  if (core.statusText) res.statusMessage = core.statusText;
  if (core.headers) {
    for (const [k, v] of Object.entries(core.headers)) res.setHeader(k, v);
  }

  if (core.streamBody) {
    // Flush headers before reading so SSE/streaming clients receive them
    // immediately even before the first upstream chunk arrives.
    if (typeof res.flushHeaders === "function") res.flushHeaders();
    const reader = core.streamBody.getReader();
    // eslint-disable-next-line no-constant-condition
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      res.write(Buffer.from(value));
    }
    res.end();
    return;
  }

  if (core.jsonBody !== undefined) {
    if (!core.headers?.["content-type"]) {
      res.setHeader("Content-Type", "application/json");
    }
    res.end(JSON.stringify(core.jsonBody));
    return;
  }

  // No body (e.g. HEAD / empty upstream responses).
  res.end();
}

/** Write a 500 with the real error message so failures are debuggable in the
 *  browser Network tab instead of an opaque "Internal Server Error". */
export function sendError(res: ServerResponse, err: unknown): void {
  const message = err instanceof Error ? err.message : String(err);
  // eslint-disable-next-line no-console
  console.error("[api error]", err);
  res.statusCode = 500;
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify({ error: message }));
}
