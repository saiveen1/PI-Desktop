import type { TraceBody } from "./call-trace-body.js";

/** Read only bytes the SDK actually consumes; no tee, clone, extra reader or
 * truncation of its stream. Never parse a partial error document as raw prose. */
export function observeErrorBody(response: Response, limit: number, capture: (v: unknown) => TraceBody,
  record: (body: TraceBody) => void): Response {
  if (response.ok || !response.body) return response;
  try {
    const chunks: Buffer[] = [];
    let size = 0, clipped = false;
    const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        controller.enqueue(chunk);
        if (clipped || !chunk.byteLength) return;
        if (chunk.byteLength > limit - size || chunks.length >= Math.ceil(limit / 16)) {
          clipped = true;
          chunks.length = 0;
        } else { chunks.push(Buffer.from(chunk)); size += chunk.byteLength; }
      },
      flush() {
        if (clipped) { record({ format: "text", state: "truncated", body: "HTTP error body exceeded capture budget." }); return; }
        const text = Buffer.concat(chunks, size).toString("utf8");
        let payload: unknown = text;
        try { payload = JSON.parse(text); } catch { /* Error endpoints also return plain text. */ }
        record(capture({ source: "http-error-body", status: response.status, payload }));
      },
    }));
    const observed = new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
    Object.defineProperties(observed, { url: { value: response.url }, redirected: { value: response.redirected }, type: { value: response.type } });
    return observed;
  } catch { return response; }
}
