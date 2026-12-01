import { types } from "node:util";
import type { CallTraceEntry } from "@pi-desktop/shared";
import { redactObserverText } from "./observer-guard-evidence.js";

export type TraceBody = Pick<CallTraceEntry, "format"> & {
  body: string; state: "complete" | "truncated" | "unavailable";
};
export const unavailable = (body: string): TraceBody => ({ body, format: "text", state: "unavailable" });
const hidden = "[REDACTED]";
const omitted = "[omitted]";
const sensitive = /headers?|authorization|cookie|credential|password|passwd|secret|privatekey|apikey|accesskey|sessionkey|token$|signature|base64|b64json|encryptedcontent/iu;
const binary = /^(?:data|bytes|blob|inlinedata|partialimageb64)$/iu;
const quotedCredential = /((?:token|secret|password|passwd|credential|api[_-]?key|authorization|cookie|headers?)["']?[^\S\r\n]*[:=][^\S\r\n]*)(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\r\n]+)/giu;

/** Build a bounded plain-data projection; never invoke getters, toJSON, or a proxy.
 * Large binary values are skipped before traversing or copying them. The byte cap
 * applies to the actual UTF-8 RPC body, including JSON escaping and punctuation. */
export function traceBody(value: unknown, maxBytes: number, secrets: readonly string[]): TraceBody {
  let remaining = maxBytes, nodes = 0, truncated = false;
  const seen = new WeakSet<object>();
  const cut = () => { truncated = true; return omitted; };
  const project = (v: unknown, depth: number, embedded = false): unknown => {
    if (++nodes > 4096 || remaining <= 0 || depth > 16) return cut();
    remaining -= 8;
    if (typeof v === "string") {
      let text = v;
      if (text.length > remaining) {
        truncated = true;
        // Do not expose the tail of a partially captured credential or a private-key block.
        const end = text.lastIndexOf("\n", Math.max(0, remaining));
        text = end < 0 ? omitted : text.slice(0, end);
      }
      remaining -= text.length;
      if (/^\s*data:[^,]{0,255};base64,/iu.test(text)) return hidden;
      if (!embedded && /^\s*[\[{]/u.test(text)) {
        try { return JSON.stringify(project(JSON.parse(text), depth + 1, true)); }
        catch { /* Not an embedded JSON document. */ }
      }
      if (secrets.some(s => s && s.length < 4 && text.includes(s))) return hidden;
      return redactObserverText(text.replace(quotedCredential, "$1[REDACTED]"), secrets)
        .replace(/data:[^,\s]{0,255};base64,[\w+/=-]*/giu, hidden)
        .replace(/[A-Za-z0-9+/_-]{64,}={0,2}/gu, hidden);
    }
    if (v === null || typeof v === "boolean" || typeof v === "number") return v;
    if (typeof v !== "object" || types.isProxy(v) || ArrayBuffer.isView(v) || v instanceof ArrayBuffer) return omitted;
    if (seen.has(v)) return cut();
    seen.add(v);
    const array = Array.isArray(v);
    if (!array && Object.getPrototypeOf(v) !== Object.prototype && Object.getPrototypeOf(v) !== null) return omitted;
    const field = (key: string) => Object.getOwnPropertyDescriptor(v, key)?.value;
    const namedSecret = [field("name"), field("key"), array ? field("0") : undefined].some(name =>
      typeof name === "string" && name.length < 256 && sensitive.test(name.replace(/[^a-z0-9]/gi, "")));
    const imageResult = field("type") === "image_generation_call";
    const output: Record<string, unknown> | unknown[] = array ? [] : Object.create(null);
    // Cap work on arrays independently of their (possibly sparse) length.
    if (array) {
      for (let i = 0; i < v.length; i++) {
        if (remaining < 32 || nodes >= 4096) { cut(); break; }
        const desc = Object.getOwnPropertyDescriptor(v, i);
        (output as unknown[]).push(namedSecret && i === 1 ? hidden : desc && "value" in desc ? project(desc.value, depth + 1) : null);
      }
    } else {
      for (const key in v) {
        if (remaining < 32 || nodes >= 4096) { cut(); break; }
        remaining -= Math.min(key.length, 256) + 4;
        if (key.length > 256) { cut(); continue; }
        const desc = Object.getOwnPropertyDescriptor(v, key);
        if (!desc || !("value" in desc) || desc.value === undefined || key === "__proto__") continue;
        const normalized = key.replace(/[^a-z0-9]/gi, "");
        const safeKey = project(key, depth + 1, true) as string;
        (output as Record<string, unknown>)[safeKey] = sensitive.test(normalized) || binary.test(normalized)
          || (imageResult && key === "result") || (namedSecret && key === "value") ? hidden : project(desc.value, depth + 1);
      }
    }
    seen.delete(v);
    return output;
  };
  try {
    const body = JSON.stringify(project(value, 0));
    if (Buffer.byteLength(body) <= maxBytes) return { body, format: "json", state: truncated ? "truncated" : "complete" };
    // Only already-scrubbed text is eligible for a clipped preview.
    return { body: Buffer.from(body).subarray(0, Math.max(0, maxBytes - 3)).toString("utf8"), format: "text", state: "truncated" };
  } catch { return unavailable("Trace value could not be represented safely."); }
}
