// Google Generative Language API handling for the browser proxy (/api/proxy).
// Translates OpenAI chat/completions requests to Google's generateContent /
// streamGenerateContent format and back, so the frontend can drive Gemini
// through the same OpenAI-compatible client it uses for every other provider.
// Ported verbatim from the old Vercel Edge function api/proxy.ts.
import type { CoreRequest, CoreResponse } from "../utils/http.js";
import { jsonResponse } from "../utils/http.js";

/** Translate an OpenAI chat completions request to Google generateContent. */
export async function handleGoogleChatCompletion(
  req: CoreRequest,
  apiKey: string
): Promise<CoreResponse> {
  let openaiBody: any;
  try {
    openaiBody = await req.json();
  } catch {
    return jsonResponse(400, { error: "Invalid JSON body" });
  }

  const model = openaiBody.model || "gemini-pro";
  const messages = openaiBody.messages || [];
  const stream = openaiBody.stream === true;

  // Convert OpenAI messages to Google format
  const contents: any[] = [];
  let systemInstruction: string | undefined;

  for (const msg of messages) {
    if (msg.role === "system") {
      // Google uses systemInstruction separately
      systemInstruction = typeof msg.content === "string" ? msg.content : "";
      continue;
    }

    const role = msg.role === "assistant" ? "model" : "user";
    const parts: any[] = [];

    if (typeof msg.content === "string") {
      if (msg.content.trim()) {
        parts.push({ text: msg.content });
      }
    } else if (Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (part.type === "text" && part.text) {
          parts.push({ text: part.text });
        } else if (part.type === "image_url") {
          // Convert data URL to inline data format
          const url = part.image_url?.url || "";
          if (url.startsWith("data:")) {
            const match = url.match(/^data:(.*?);base64,(.*)$/);
            if (match) {
              parts.push({
                inlineData: {
                  mimeType: match[1],
                  data: match[2],
                },
              });
            }
          }
        }
      }
    }

    if (parts.length > 0) {
      contents.push({ role, parts });
    }
  }

  // Google requires at least one user message
  if (contents.length === 0) {
    contents.push({
      role: "user",
      parts: [{ text: "Hello" }],
    });
  }

  // Build Google API request
  const googleBody: any = {
    contents,
  };

  const generationConfig: any = {};
  if (openaiBody.temperature !== undefined) {
    generationConfig.temperature = openaiBody.temperature;
  }
  if (openaiBody.max_tokens || openaiBody.max_completion_tokens) {
    generationConfig.maxOutputTokens =
      openaiBody.max_tokens || openaiBody.max_completion_tokens;
  }
  if (openaiBody.top_p !== undefined) {
    generationConfig.topP = openaiBody.top_p;
  }
  if (openaiBody.stop_sequences && Array.isArray(openaiBody.stop_sequences)) {
    generationConfig.stopSequences = openaiBody.stop_sequences;
  } else if (openaiBody.stop && Array.isArray(openaiBody.stop)) {
    generationConfig.stopSequences = openaiBody.stop;
  }

  if (Object.keys(generationConfig).length > 0) {
    googleBody.generationConfig = generationConfig;
  }

  if (systemInstruction) {
    googleBody.systemInstruction = { parts: [{ text: systemInstruction }] };
  }

  // Make request to Google API
  const endpoint = stream ? "streamGenerateContent" : "generateContent";
  const googleUrl = `https://generativelanguage.googleapis.com/v1beta/models/${model}:${endpoint}?key=${encodeURIComponent(apiKey)}`;

  try {
    const upstream = await fetch(googleUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(googleBody),
    });

    if (!upstream.ok) {
      const errorText = await upstream.text();

      // Try to parse and format Google error for better UX
      try {
        const errorJson = JSON.parse(errorText);
        const errorMsg = errorJson.error?.message || errorText;

        return jsonResponse(upstream.status, {
          error: {
            message: errorMsg,
            type: "google_api_error",
            code: errorJson.error?.code || upstream.status,
          },
        });
      } catch {
        return jsonResponse(upstream.status, {
          error: {
            message: errorText,
            type: "google_api_error",
            code: upstream.status,
          },
        });
      }
    }

    if (stream) {
      return streamGoogleResponse(upstream);
    } else {
      return convertGoogleResponse(await upstream.json());
    }
  } catch (err) {
    return jsonResponse(502, {
      error:
        err instanceof Error ? err.message : "Google API request failed",
    });
  }
}

/** Convert a Google non-streaming response to OpenAI format. */
export function convertGoogleResponse(googleResp: any): CoreResponse {
  const candidate = googleResp.candidates?.[0];
  const content = candidate?.content;
  const parts = content?.parts || [];
  const text = parts.map((p: any) => p.text || "").join("");

  const openaiResp = {
    id: `chatcmpl-${Date.now()}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: googleResp.modelVersion || "gemini-pro",
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: text,
        },
        finish_reason: candidate?.finishReason?.toLowerCase() || "stop",
      },
    ],
    usage: {
      prompt_tokens: googleResp.usageMetadata?.promptTokenCount || 0,
      completion_tokens: googleResp.usageMetadata?.candidatesTokenCount || 0,
      total_tokens: googleResp.usageMetadata?.totalTokenCount || 0,
    },
  };

  return jsonResponse(200, openaiResp);
}

/** Convert a Google streaming response to OpenAI SSE format. */
export function streamGoogleResponse(upstream: Response): CoreResponse {
  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();

  (async () => {
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      reader = upstream.body?.getReader();
      if (!reader) {
        await writer.close();
        return;
      }

      let buffer = "";
      const chatId = `chatcmpl-${Date.now()}`;
      let finished = false;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });

        // Google streams JSON array: [{"candidates":[...]},{"candidates":[...]}]
        // Parse complete JSON objects from buffer (string-aware so braces
        // inside text values are not miscounted).
        const { objects, rest } = extractJSONObjects(buffer);
        buffer = rest;

        for (const chunkStr of objects) {
          let googleChunk: any;
          try {
            googleChunk = JSON.parse(chunkStr);
          } catch (e) {
            // Skip malformed JSON
            continue;
          }
          const candidate = googleChunk.candidates?.[0];

          if (candidate) {
            const parts = candidate?.content?.parts || [];
            const text = parts.map((p: any) => p.text || "").join("");

            // Send text delta if there's content
            if (text) {
              const openaiChunk = {
                id: chatId,
                object: "chat.completion.chunk",
                created: Math.floor(Date.now() / 1000),
                model: googleChunk.modelVersion || "gemini-pro",
                choices: [
                  {
                    index: 0,
                    delta: { content: text },
                    finish_reason: null,
                  },
                ],
              };

              await writer.write(
                encoder.encode(`data: ${JSON.stringify(openaiChunk)}\n\n`)
              );
            }

            // Send finish reason if present (Google only sets it on the final
            // chunk). The text and the finish chunk may share one chunk.
            if (candidate?.finishReason && !finished) {
              finished = true;
              const finalChunk = {
                id: chatId,
                object: "chat.completion.chunk",
                created: Math.floor(Date.now() / 1000),
                model: googleChunk.modelVersion || "gemini-pro",
                choices: [
                  {
                    index: 0,
                    delta: {},
                    finish_reason:
                      String(candidate.finishReason).toLowerCase() ===
                      "max_tokens"
                        ? "length"
                        : "stop",
                  },
                ],
              };
              await writer.write(
                encoder.encode(`data: ${JSON.stringify(finalChunk)}\n\n`)
              );
            }

            // Add usage info if present
            if (googleChunk.usageMetadata) {
              const usageChunk = {
                id: chatId,
                object: "chat.completion.chunk",
                created: Math.floor(Date.now() / 1000),
                model: googleChunk.modelVersion || "gemini-pro",
                choices: [],
                usage: {
                  prompt_tokens:
                    googleChunk.usageMetadata.promptTokenCount || 0,
                  completion_tokens:
                    googleChunk.usageMetadata.candidatesTokenCount || 0,
                  total_tokens:
                    googleChunk.usageMetadata.totalTokenCount || 0,
                },
              };
              await writer.write(
                encoder.encode(`data: ${JSON.stringify(usageChunk)}\n\n`)
              );
            }
          }
        }
      }

      // Flush any remaining partial JSON in the buffer.
      const { objects, rest } = extractJSONObjects(buffer);
      for (const chunkStr of objects) {
        let googleChunk: any;
        try {
          googleChunk = JSON.parse(chunkStr);
        } catch {
          continue;
        }
        const candidate = googleChunk.candidates?.[0];
        const parts = candidate?.content?.parts || [];
        const text = parts.map((p: any) => p.text || "").join("");
        if (text) {
          const openaiChunk = {
            id: chatId,
            object: "chat.completion.chunk",
            created: Math.floor(Date.now() / 1000),
            model: googleChunk.modelVersion || "gemini-pro",
            choices: [{ index: 0, delta: { content: text }, finish_reason: null }],
          };
          await writer.write(encoder.encode(`data: ${JSON.stringify(openaiChunk)}\n\n`));
        }
      }

      // Send final [DONE] message
      await writer.write(encoder.encode("data: [DONE]\n\n"));
      await writer.close();
    } catch (err) {
      console.error("Stream error:", err);
      try {
        await reader?.cancel();
      } catch {
        // Reader already closed
      }
      try {
        await writer.abort(err);
      } catch (abortErr) {
        // Writer already closed
      }
    }
  })();

  return {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
    streamBody: readable,
  };
}

/** Split a Google stream buffer into complete JSON objects, string-aware so
 *  braces inside string values are not miscounted. */
function extractJSONObjects(buffer: string): { objects: string[]; rest: string } {
  const objects: string[] = [];
  let idx = 0;
  while (idx < buffer.length) {
    const start = buffer.indexOf("{", idx);
    if (start < 0) break;
    let braceCount = 0;
    let inString = false;
    let escaped = false;
    let end = -1;
    for (let i = start; i < buffer.length; i++) {
      const c = buffer[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (c === "\\") escaped = true;
        else if (c === '"') inString = false;
      } else if (c === '"') {
        inString = true;
      } else if (c === "{") {
        braceCount++;
      } else if (c === "}") {
        braceCount--;
        if (braceCount === 0) {
          end = i + 1;
          break;
        }
      }
    }
    if (end < 0) break;
    objects.push(buffer.slice(start, end));
    idx = end;
  }
  return { objects, rest: buffer.slice(idx) };
}
