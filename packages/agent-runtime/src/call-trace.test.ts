import { describe, expect, it, vi } from "vitest";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { CallTraceEntry, CallTraceKind } from "@pi-desktop/shared";
import { CallTraceAttempt } from "./call-trace-attempt.js";
import { traceBody, type TraceBody } from "./call-trace-body.js";
import { RuntimeCallTrace } from "./call-trace.js";
import { responsesModel } from "./test-support/responses-terminal-fixture.js";
import { usageToPi } from "./agent-messages.js";

const msg: AssistantMessage = { role: "assistant", api: responsesModel.api, model: responsesModel.id,
  provider: "fixture", usage: usageToPi(undefined), stopReason: "stop", content: [], timestamp: 1 };

describe("local call-trace data boundary", () => {
  it("projects structured/embedded secrets and binary values before transfer without mutating or invoking untrusted values", () => {
    const get = vi.fn(() => { throw Error("Getter executed"); });
    const value = { headers: { sample: "private-1" }, env: { name: "SERVICE_TOKEN", value: "private-2" },
      arguments: JSON.stringify({ nested: { password: "private-3" } }), text: "Use synthetic-key now.",
      list: [["Authorization", "private-4"]], image: { type: "image_generation_call", result: "QUJD" },
      source: { data: "X".repeat(4 * 1024 * 1024) }, large: Buffer.alloc(5), ordinary: "home" };
    Object.defineProperty(value, "trap", { enumerable: true, get });
    const result = traceBody(value, 1024, ["synthetic-key"]);
    expect(result).toMatchObject({ state: "complete", format: "json" });
    expect(result.body).not.toMatch(/private-[1-4]|QUJD|synthetic-key|XXXX/);
    expect(JSON.parse(result.body)).toMatchObject({ headers: "[REDACTED]", ordinary: "home" });
    expect(get).not.toHaveBeenCalled();
    expect(value.env.value).toBe("private-2");
  });
  it("keeps a 100 KiB prompt within its configured cap and bounds wide, cyclic, non-ASCII inputs", () => {
    const text = "Keep the credential example explanatory. ".repeat(3000);
    expect(JSON.parse(traceBody({ text }, 256 * 1024, []).body)).toEqual({ text });
    const value: unknown[] = []; value.push(value, ...Array.from({ length: 5000 }, () => "🙂 漢字"));
    const entry = traceBody(value, 1024, []);
    expect(entry.state).toBe("truncated"); expect(Buffer.byteLength(entry.body)).toBeLessThanOrEqual(1024);
  });
  it("distinguishes adapter fallback from wire, preserves hooks, and caps raw batches without exposing fragmented credentials", async () => {
    const entries: (TraceBody & { kind: CallTraceKind })[] = [];
    const attempt = new CallTraceAttempt("google-generative-ai", 1024, ["synthetic-key"], true, (kind, data) => entries.push({ ...data, kind }));
    const opts = attempt.options({ onPayload: async () => ({ modified: true }) });
    expect(opts.fetch).toBeUndefined();
    expect(await opts.onPayload?.({ original: true }, responsesModel)).toEqual({ modified: true });
    for (let i = 0; i < 100; i++) await opts.onProviderStreamEvent?.({ type: "response.output_text.delta", delta: "synthetic-" }, responsesModel);
    attempt.finish(msg);
    expect(JSON.parse(entries[0]!.body)).toEqual({ source: "adapter-onPayload", wireBodyObserved: false, payload: { modified: true } });
    expect(entries.filter(e => e.kind === "raw")).toHaveLength(1);
    const raw = entries.find(e => e.kind === "raw")!;
    expect(raw.state).toBe("truncated"); expect(raw.body).not.toContain("synthetic-");
    expect(Buffer.byteLength(raw.body)).toBeLessThanOrEqual(1024);
  });
  it.each([
    { choices: [{ index: 0, finish_reason: "stop", delta: {} }], usage: { total_tokens: 21 } },
    { candidates: [{ index: 0, finishReason: "STOP" }], usageMetadata: { totalTokenCount: 21 } },
    { type: "message_stop" },
  ])("keeps decoded provider stop fields separate from the normalized completion", async frame => {
    const entries: (TraceBody & { kind: CallTraceKind })[] = [];
    const attempt = new CallTraceAttempt("openai-completions", 4096, [], true, (kind, body) => entries.push({ ...body, kind }));
    await attempt.options({}).onProviderStreamEvent?.(frame, responsesModel);
    attempt.finish(msg);
    const responses = entries.filter(e => e.kind === "response").map(e => JSON.parse(e.body));
    expect(responses).toContainEqual({ source: "provider-event", frame });
    expect(responses).toContainEqual(expect.objectContaining({ source: "adapter-terminal" }));
    const raw = JSON.parse(entries.find(e => e.kind === "raw")!.body)[0];
    if ("choices" in frame) expect(raw).toMatchObject({ choices: [{ index: 0, finish_reason: "stop" }], usage: frame.usage });
    else if ("candidates" in frame) expect(raw).toMatchObject({ candidates: [{ index: 0, finishReason: "STOP" }], usage: frame.usageMetadata });
    else expect(raw).toEqual(frame);
  });
  it("does not stall on queued appends and leaves a bounded ordered loss receipt after saturation and a failed write", async () => {
    const entries: (CallTraceEntry & TraceBody)[] = [];
    let release!: () => void, drained!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const notice = new Promise<void>(resolve => { drained = resolve; });
    const trace = new RuntimeCallTrace({ call: async <T>(method: string, params?: unknown): Promise<T> => {
      if (method === "session.callTracePolicy") return { enabled: true, rawEvents: false, maxEntryKiB: 1, quotaMiB: 1 } as T;
      const entry = params as CallTraceEntry & TraceBody;
      entries.push(entry);
      if (entries.length === 1) { await blocked; throw Error("Write failed"); }
      if (entry.kind === "error") drained();
      return undefined as T;
    } }, "s", () => []);
    await trace.begin("t");
    for (let i = 0; i < 1000; i++) trace.turn("t")!.tool({ type: "tool_execution_start", toolName: "Read", toolCallId: `c${i}`, args: { i } });
    expect(entries).toHaveLength(1);
    release(); await notice;
    expect(entries).toHaveLength(65);
    expect(JSON.parse(entries[63]!.body).callId).toBe("c63");
    expect(entries.at(-1)).toMatchObject({ kind: "error", state: "truncated" });
  });
  it("times out a missing grant and ignores its late reply without enabling a subsequent turn", async () => {
    let resolve!: (v: unknown) => void;
    const delayed = new Promise<unknown>(r => { resolve = r; });
    const secrets = vi.fn(() => []);
    const trace = new RuntimeCallTrace({ call: async <T>() => await delayed as T }, "s", secrets);
    await trace.begin("blocked");
    expect(trace.turn("blocked")).toBeUndefined();
    resolve({ enabled: true, rawEvents: true, maxEntryKiB: 16, quotaMiB: 1 });
    await delayed;
    expect(trace.turn("blocked")).toBeUndefined(); expect(secrets).not.toHaveBeenCalled();
  });
  it("does not consume an HTTP error body independently of the SDK or send raw credential fields", async () => {
    const entries: (TraceBody & { kind: CallTraceKind })[] = [];
    const errorPayload = { message: "invalid", credential: "private-http" };
    const attempt = new CallTraceAttempt("openai-responses", 1024, [], false, (kind, data) => entries.push({ ...data, kind }));
    const opts = attempt.options({ fetch: async () => new Response(JSON.stringify(errorPayload), { status: 403 }) });
    const response = await opts.fetch!("https://fixture.invalid", { body: "{}", method: "POST" });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual(errorPayload);
    attempt.finish({ ...msg, stopReason: "error" });
    expect(entries.filter(e => e.kind === "response").map(e => JSON.parse(e.body))).toContainEqual({
      source: "http-error-body", status: 403, payload: { message: "invalid", credential: "[REDACTED]" },
    });
    expect(JSON.stringify(entries)).not.toContain("private-http");
    expect(entries.some(e => e.kind === "raw")).toBe(false);
  });
  it.each([undefined, { enabled: true }, { enabled: true, rawEvents: true, quotaMiB: 1, maxEntryKiB: 65536 },
    { enabled: false, rawEvents: true, maxEntryKiB: 256, quotaMiB: 16 }])("fails closed without materializing secrets for an invalid or disabled grant", async reply => {
    const secrets = vi.fn(() => []);
    const trace = new RuntimeCallTrace({ call: async <T>() => reply as T }, "s", secrets);
    await trace.begin("t"); expect(trace.turn("t")).toBeUndefined(); expect(secrets).not.toHaveBeenCalled();
  });
});
