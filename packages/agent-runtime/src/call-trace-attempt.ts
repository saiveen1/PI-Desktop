import type { Api, AssistantMessage, AssistantMessageEvent, SimpleStreamOptions } from "@earendil-works/pi-ai";
import type { CallTraceKind } from "@pi-desktop/shared";
import { traceBody, unavailable, type TraceBody } from "./call-trace-body.js";
import { adapterAcceptsCustomFetch } from "./provider-binding.js";
import { observeErrorBody } from "./call-trace-http.js";

// Parsing is bounded by the shared maximum setting, even for image-heavy requests.
const MAX_WIRE_PARSE = 1024 * 1024;
const terminal = /^response\.(?:(?:output_item|content_part|output_text|reasoning_summary_(?:text|part)|function_call_arguments)\.done|completed|done|failed|incomplete)$/u;

/** One invocation of the physical retry factory. No mutable turn lookup in any hook. */
export class CallTraceAttempt {
  private adapterPayload?: unknown;
  private requestSeen = false;
  private settled = false;
  private status?: number;
  private terminalFrames = 0;
  private errorBodySeen = false;
  private raw: string[] = [];
  private rawBytes = 2;
  private rawClipped = false;
  private text = "";
  private thinking = "";
  private chunks = 0;
  private streamClipped = false;

  constructor(private api: Api, private limit: number, private secrets: readonly string[],
    private rawEnabled: boolean, private send: (kind: CallTraceKind, data: TraceBody) => void,
    private sources?: Readonly<Record<string, string>>) {}

  options(options: SimpleStreamOptions): SimpleStreamOptions {
    const fetch = options.fetch ?? globalThis.fetch;
    return { ...options,
      ...(adapterAcceptsCustomFetch(this.api) ? { fetch: (async (input, init) => {
        this.wireRequest(init?.body);
        const response = await fetch(input, init);
        this.status = response.status;
        return observeErrorBody(response, this.limit, v => this.capture(v), body => {
          if (!this.settled) { this.errorBodySeen = true; this.send("response", body); }
        });
      }) satisfies NonNullable<SimpleStreamOptions["fetch"]> } : {}),
      onPayload: async (payload, model) => {
        const changed = await options.onPayload?.(payload, model);
        this.adapterPayload = changed ?? payload;
        return changed;
      },
      onProviderStreamEvent: async (frame, model) => {
        try { this.providerFrame(frame); } catch { /* Malformed extension frame: fail open. */ }
        await options.onProviderStreamEvent?.(frame, model);
      },
    };
  }

  private capture(value: unknown, limit = this.limit) { return traceBody(value, limit, this.secrets); }

  private captureRequest(value: unknown) {
    const entry = this.capture(value);
    if (entry.state !== "complete" || entry.format !== "json" || !this.sources) return entry;
    // Match against the retained, scrubbed payload, not an earlier context or the wire object.
    // Append evidence only if it fits without modifying or shortening the original capture.
    try {
      const payload = traceRecord(JSON.parse(entry.body))?.payload;
      const matches = instructionSourceMatches(this.api, payload, this.sources, this.limit, this.secrets);
      if (matches.length === 0) return entry;
      const body = `${entry.body.slice(0, -1)},"instructionSourceMatches":${JSON.stringify(matches)}}`;
      if (Buffer.byteLength(body) <= this.limit) return { ...entry, body };
    } catch { /* Diagnostic enrichment must never interfere with capture or dispatch. */ }
    return entry;
  }

  private wireRequest(body: unknown) {
    // Never clone a Request, consume a user's stream or retain the whole HTTP frame.
    try {
      const text = typeof body === "string" && body.length <= MAX_WIRE_PARSE ? body :
        body instanceof Uint8Array && body.byteLength <= MAX_WIRE_PARSE ? Buffer.from(body.buffer, body.byteOffset, body.byteLength).toString("utf8") : undefined;
      if (text !== undefined) {
        const payload: unknown = JSON.parse(text);
        this.send("request", this.captureRequest({ source: "http-body", payload }));
        this.requestSeen = true;
        this.adapterPayload = undefined;
        return;
      }
    } catch { /* Unreadable/non-JSON transport body: keep its provenance explicit. */ }
    this.fallbackRequest();
  }

  private fallbackRequest() {
    if (this.requestSeen) return;
    this.requestSeen = true;
    this.send("request", this.adapterPayload === undefined ? unavailable("Request body was not exposed by the transport.") :
      this.captureRequest({ source: "adapter-onPayload", wireBodyObserved: false, payload: this.adapterPayload }));
    this.adapterPayload = undefined;
  }

  private providerFrame(value: unknown) {
    if (this.settled) return;
    this.fallbackRequest();
    if (!value || typeof value !== "object") return;
    // Snapshot decoded provider frames BEFORE pi normalizes/repairs terminal content.
    const frame = value as Record<string, unknown>;
    const type = typeof frame.type === "string" ? frame.type : "";
    const choices = Array.isArray(frame.choices) ? frame.choices : Array.isArray(frame.candidates) ? frame.candidates : undefined;
    const choice = choices?.[0];
    if (terminal.test(type) || type === "message_stop" || type === "message_delta" || type === "error" ||
      "messageStop" in frame || (choice && typeof choice === "object" && (choice.finish_reason || choice.finishReason))) {
      if (++this.terminalFrames <= 64 || /^response\.(completed|done|failed|incomplete)$/u.test(type))
        this.send("response", this.capture({ source: "provider-event", frame }));
      else if (this.terminalFrames === 65) this.send("response", { body: "Additional terminal items omitted.", format: "text", state: "truncated" });
    }
    if (!this.rawEnabled || this.rawClipped) return;
    const room = this.limit - this.rawBytes;
    if (room < 128 || this.raw.length >= Math.ceil(this.limit / 32)) { this.rawClipped = true; return; }
    // Incremental strings (including JSON argument fragments) cannot be redacted
    // independently: one credential can span several events. Preserve the frame
    // envelope, with complete text captured separately after reassembly.
    const projected = type.endsWith(".delta") || type === "content_block_delta" ?
      { type, output_index: frame.output_index, content_index: frame.content_index, delta: "[fragment omitted]" } :
      choices ? { id: frame.id, model: frame.model ?? frame.modelVersion, usage: frame.usage ?? frame.usageMetadata,
        [Array.isArray(frame.choices) ? "choices" : "candidates"]: choices.slice(0, 16).map(item => ({
          index: item?.index, finish_reason: item?.finish_reason, finishReason: item?.finishReason, fragment: "[fragment omitted]",
        })) } : "contentBlockDelta" in frame ? { type: "contentBlockDelta", fragment: "[fragment omitted]" } : frame;
    const safe = this.capture(projected, room - 1);
    if (safe.format !== "json") { this.rawClipped = true; return; }
    this.raw.push(safe.body);
    this.rawBytes += Buffer.byteLength(safe.body) + 1;
    if (safe.state !== "complete") this.rawClipped = true;
  }

  event(event: AssistantMessageEvent) {
    if (this.settled) return;
    if (event.type === "text_delta" || event.type === "thinking_delta") {
      if (this.streamClipped) return;
      if (++this.chunks > 32768 || event.delta.length > this.limit - this.text.length - this.thinking.length) {
        this.streamClipped = true; return;
      }
      if (event.type === "text_delta") this.text += event.delta;
      else this.thinking += event.delta;
      return;
    }
    if (event.type === "done") this.finish(event.message);
    else if (event.type === "error") this.finish(event.error);
  }

  finish(message: AssistantMessage) {
    if (this.settled) return;
    this.settled = true;
    this.fallbackRequest();
    if (this.rawEnabled) this.send("raw", this.raw.length || this.rawClipped ? {
      body: `[${this.raw.join(",")}]`, format: "json", state: this.rawClipped ? "truncated" : "complete",
    } : unavailable("No provider stream events exposed by this adapter."));
    this.raw = [];
    // A truncated last fragment might be half a credential: drop its last line.
    const completeLines = (s: string) => this.streamClipped ? s.slice(0, Math.max(0, s.lastIndexOf("\n"))) : s;
    const stream = this.capture({ source: "adapter-deltas", text: completeLines(this.text), thinking: completeLines(this.thinking) });
    this.send("stream", this.streamClipped ? { ...stream, state: "truncated" } : stream);
    this.text = this.thinking = "";
    if (this.status !== undefined && this.status >= 400 && !this.errorBodySeen)
      this.send("response", unavailable("HTTP error body was not exposed by the transport."));
    this.send(message.stopReason === "error" || message.stopReason === "aborted" ? "error" : "response", this.capture({ source: "adapter-terminal", status: this.status,
      providerTerminalObserved: this.terminalFrames > 0, message }));
  }
}

function traceRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

type InstructionMatch = { path: string; keys: string[]; scope: "whole" | "part" | "ambiguous" };
const MAX_SOURCE_KEYS = 64;
const MAX_SOURCE_MATCHES = 64;

function instructionSourceMatches(api: Api, value: unknown, sources: Readonly<Record<string, string>>,
  limit: number, secrets: readonly string[]): InstructionMatch[] {
  const matches: InstructionMatch[] = [];
  const payload = traceRecord(value);
  if (!payload) return matches;
  const candidates = new Map<string, string[]>();
  let budget = limit;
  let checked = 0;
  for (const key in sources) {
    if (++checked > MAX_SOURCE_KEYS) break;
    const text: unknown = Object.getOwnPropertyDescriptor(sources, key)?.value;
    if (typeof text !== "string" || !text || text.length > limit ||
        text.includes("[REDACTED]") || text.includes("[omitted]")) continue;
    const keys = candidates.get(text);
    if (!keys) {
      if (text.length > budget) continue;
      budget -= text.length;
    }
    // Keep even an unsafe label's text in the ambiguity set, but never emit
    // such a label or attribute its identical text to another source alone.
    const safeKey = key.length > 0 && key.length <= 160 && !/[\u0000-\u001f\u007f]/u.test(key) &&
      !/(?:^|:)(?:[a-z]:)?[\\/]/iu.test(key) && !key.includes("[REDACTED]") &&
      traceBody(key, 1024, secrets).body === JSON.stringify(key) ? key : "";
    if (keys) keys.push(safeKey);
    else candidates.set(text, [safeKey]);
  }
  if (candidates.size === 0) return matches;

  const match = (block: unknown, path: string) => {
    if (typeof block !== "string" || !block || matches.length >= MAX_SOURCE_MATCHES) return;
    const bounded = `\n\n${block}\n\n`;
    for (const [text, keys] of candidates) {
      if (keys.includes("") || text.length > block.length || !bounded.includes(`\n\n${text}\n\n`)) continue;
      matches.push({ path, keys, scope: keys.length > 1 ? "ambiguous" : text === block ? "whole" : "part" });
      if (matches.length >= MAX_SOURCE_MATCHES) break;
    }
  };
  const content = (value: unknown, path: string) => {
    if (!Array.isArray(value)) { match(value, path); return; }
    value.forEach((block, i) => {
      const part = traceRecord(block);
      if (part?.type === "text" || part?.type === "input_text") match(part.text, `${path}[${i}].text`);
    });
  };
  const roles = (messages: unknown, path: string, structured = false) => {
    if (!Array.isArray(messages)) return;
    messages.forEach((item, i) => {
      const message = traceRecord(item);
      if ((message?.role !== "system" && message?.role !== "developer") ||
          (message.type !== undefined && message.type !== "message")) return;
      const at = `${path}[${i}]`;
      content(message.content, `${at}.content`);
      if (structured) {
        for (const [key, text] of Object.entries(traceRecord(message.sections) ?? {})) {
          match(text, `${at}.sections[${JSON.stringify(key)}]`);
        }
      }
    });
  };
  // These are payload fields of the current adapters, not searches through
  // conversation text, tool arguments, tool descriptions or returned data.
  switch (api) {
    case "openai-completions":
      roles(payload.messages, "messages");
      break;
    case "openai-responses":
    case "openai-codex-responses":
      match(payload.instructions, "instructions");
      roles(payload.input, "input");
      break;
    case "anthropic-messages":
      content(payload.system, "system");
      roles(payload.messages, "messages");
      break;
    case "google-generative-ai":
    case "google-vertex": {
      const path = payload.systemInstruction !== undefined ? "systemInstruction"
        : payload.system_instruction !== undefined ? "system_instruction" : "config.systemInstruction";
      const instruction = path === "config.systemInstruction" ? traceRecord(payload.config)?.systemInstruction : payload[path];
      const parts = traceRecord(instruction)?.parts;
      const matchParts = (value: unknown, field: string) => {
        if (!Array.isArray(value)) { match(value, field); return; }
        value.forEach((part, i) => typeof part === "string" ? match(part, `${field}[${i}]`)
          : match(traceRecord(part)?.text, `${field}[${i}].text`));
      };
      if (parts !== undefined) matchParts(parts, `${path}.parts`);
      else if (traceRecord(instruction)?.text !== undefined) match(traceRecord(instruction)?.text, `${path}.text`);
      else matchParts(instruction, path);
      break;
    }
    case "pi-messages": {
      const context = traceRecord(payload.context);
      match(context?.systemPrompt, "context.systemPrompt");
      roles(context?.messages, "context.messages", true);
      break;
    }
  }
  return matches;
}
