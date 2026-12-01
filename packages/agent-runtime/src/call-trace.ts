import { randomUUID } from "node:crypto";
import { clearTimeout, setTimeout } from "node:timers";
import type { Api } from "@earendil-works/pi-ai";
import type { AgentEvent } from "@earendil-works/pi-agent-core";
import { CALL_TRACE_LIMITS, type CallTraceEntry, type CallTraceTarget, type CallTraceKind } from "@pi-desktop/shared";
import { CallTraceAttempt } from "./call-trace-attempt.js";
import { traceBody, type TraceBody } from "./call-trace-body.js";
import type { RuntimeHost } from "./host-client.js";

type Append = CallTraceTarget & CallTraceEntry & TraceBody;
const POLICY_TIMEOUT_MS = 750;
const WRITE_TIMEOUT_MS = 2000;
const QUEUE_BYTES = 4 * 1024 * 1024;

/** One writer across turns: even a non-responsive Host cannot indefinitely grow
 * retained sidecar memory. Enqueue only detached, already-redacted strings. */
class TraceWriter {
  private pending: Append[] = [];
  private receipts = new Set<string>();
  private draining = false;
  private bytes = 0;
  constructor(private host: RuntimeHost) {}
  append(entry: Append) {
    let size = Buffer.byteLength(entry.body) + 256;
    if (this.pending.length >= 64 || this.bytes + size > QUEUE_BYTES) {
      // Reserve a bounded lane for one loss notice per affected turn while the writer is backlogged.
      if (this.receipts.has(entry.turnId) || this.receipts.size >= 32) return;
      this.receipts.add(entry.turnId);
      entry = { ...entry, kind: "error", state: "truncated", format: "text", body: "Trace queue full; some entries were not retained." };
      size = Buffer.byteLength(entry.body) + 256;
    }
    this.pending.push(entry);
    this.bytes += size;
    if (!this.draining) void this.drain();
  }
  private async drain() {
    this.draining = true;
    try {
      while (this.pending.length) {
        const head = this.pending[0]!;
        try { await this.host.call("session.appendCallTrace", head, WRITE_TIMEOUT_MS); }
        catch { /* Best effort, no retries; do not log sensitive RPC errors. */ }
        this.pending.shift();
        this.bytes -= Buffer.byteLength(head.body) + 256;
      }
    } finally { this.draining = false; this.receipts.clear(); }
  }
}

class TurnTrace {
  private sequence = 0;
  private calls = new Map<string, number>();
  constructor(private target: CallTraceTarget, private writer: TraceWriter, private limit: number,
    private secrets: readonly string[], private raw: boolean) {}
  private append(kind: CallTraceKind, attempt: number, data: TraceBody) {
    this.writer.append({ ...this.target, kind, attempt, id: randomUUID(), at: Date.now(), ...data });
  }
  attempt(api: Api, sources?: Readonly<Record<string, string>>) {
    const index = ++this.sequence;
    return new CallTraceAttempt(api, this.limit, this.secrets, this.raw, (kind, body) => this.append(kind, index, body), sources);
  }
  tool(event: AgentEvent) {
    if (event.type === "tool_execution_start") {
      if (this.calls.size < 1024) this.calls.set(event.toolCallId, this.sequence);
      this.append("toolCall", this.sequence, traceBody({ callId: event.toolCallId, name: event.toolName, arguments: event.args }, this.limit, this.secrets));
    } else if (event.type === "tool_execution_end") {
      const index = this.calls.get(event.toolCallId) ?? 0;
      this.calls.delete(event.toolCallId);
      this.append("toolResult", index, traceBody({ callId: event.toolCallId, name: event.toolName, isError: event.isError, result: event.result }, this.limit, this.secrets));
    }
  }
}

/** Turn admission is the only settings read. Absent, malformed, late or failed
 * replies all mean OFF, never a default-enabled guess on an older host. */
export class RuntimeCallTrace {
  private active?: { turnId: string; trace?: TurnTrace };
  private writer: TraceWriter;
  constructor(private host: RuntimeHost, private sessionId: string, private secrets: () => readonly string[]) {
    this.writer = new TraceWriter(host);
  }
  async begin(turnId: string) {
    const owner: NonNullable<typeof this.active> = { turnId };
    this.active = owner;
    const target = { sessionId: this.sessionId, turnId };
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const policy = await Promise.race([this.host.call("session.callTracePolicy", target, POLICY_TIMEOUT_MS),
        new Promise<undefined>(resolve => { timeout = setTimeout(() => resolve(undefined), POLICY_TIMEOUT_MS); })]);
      if (owner !== this.active || !policy || typeof policy !== "object" || !("enabled" in policy) || policy.enabled !== true ||
        !("rawEvents" in policy) || typeof policy.rawEvents !== "boolean" || !("maxEntryKiB" in policy) || !("quotaMiB" in policy)) return;
      const valid = (n: unknown, bounds: { min: number; max: number }): n is number =>
        typeof n === "number" && Number.isSafeInteger(n) && n >= bounds.min && n <= bounds.max;
      if (valid(policy.maxEntryKiB, CALL_TRACE_LIMITS.maxEntryKiB) && valid(policy.quotaMiB, CALL_TRACE_LIMITS.quotaMiB))
        owner.trace = new TurnTrace(target, this.writer, policy.maxEntryKiB * 1024, this.secrets(), policy.rawEvents);
    } catch { /* Unsupported/failed policy: continue the turn without recording. */ }
    finally { clearTimeout(timeout); }
  }
  turn(id?: string) { return this.active?.turnId === id ? this.active?.trace : undefined; }
  end(id: string) { if (this.active?.turnId === id) this.active = undefined; }
}
