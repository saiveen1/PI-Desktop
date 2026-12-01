import { createServer } from "node:http";
import { describe, expect, it } from "vitest";
import type { CallTraceEntry, CallTraceTarget } from "@pi-desktop/shared";
import { DesktopAgentRuntime } from "./runtime.js";
import { answer, messageFrames, responseBody, responsesModel, toolFrames } from "./test-support/responses-terminal-fixture.js";

type Entry = CallTraceEntry & CallTraceTarget & { body: string };

describe("call traces from a real Desktop turn", () => {
  it("pins policy before dispatch, separates repair attempts and blank provider terminal frames, and captures the real tool replay", async () => {
    const key = "synthetic-private-runtime-key";
    const policy = { enabled: true, rawEvents: true, maxEntryKiB: 1024, quotaMiB: 16 };
    const rows: Entry[] = [], targets: unknown[] = [], requests: Record<string, unknown>[] = [];
    let admit!: () => void, queried!: () => void;
    const policyGate = new Promise<void>(resolve => { admit = resolve; });
    const policyRequest = new Promise<void>(resolve => { queried = resolve; });
    const server = createServer(async (request, response) => {
      let body = "";
      for await (const chunk of request) body += chunk;
      requests.push(JSON.parse(body));
      if (requests.length === 1) { response.writeHead(400).end(); return; }
      const frames = requests.length === 2 ? [
        ...messageFrames(0, answer, [{ type: "output_text", text: "" }]), ...toolFrames(1),
      ] : messageFrames(0, "The work is complete.", [{ type: "output_text", text: "The work is complete." }]);
      if (requests.length > 5) { response.writeHead(403).end("Unexpected extra request"); return; }
      response.writeHead(200, { "content-type": "text/event-stream" }).end(responseBody(frames));
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing fixture port");
    const baseUrl = `http://127.0.0.1:${address.port}/v1`, sessionId = "trace-test";
    const runtime = new DesktopAgentRuntime({ sessionId, mode: "agent", thinkingLevel: "high",
      provider: { id: "fixture", name: "Fixture", modelId: responsesModel.id, apiKey: key, baseUrl,
        apiStyle: "responses", supportsReasoning: true, supportedThinkingLevels: ["high"],
        modelConfig: { ...responsesModel, source: "generic", baseUrl } },
      commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
      host: { call: async <T>(method: string, params?: unknown): Promise<T> => {
        if (method === "session.callTracePolicy") { targets.push(params); queried(); await policyGate; return { ...policy } as T; }
        if (method === "session.appendCallTrace") { rows.push(params as Entry); return undefined as T; }
        if (method === "tools.fileBatchCapabilities") return { version: 1, supported: false } as T;
        if (method === "provider.delegationSnapshot" || method === "session.appendMessage") return undefined as T;
        if (method === "todos.get") return { sessionId, todos: [] } as T;
        if (method === "tools.execute") { policy.enabled = false; return { ok: true,
          content: { content: [{ type: "text", text: `Checked once. ${key}` }], details: {} } } as T; }
        throw new Error(`Unexpected RPC ${method}`);
      } }, onEvent: () => {},
    });
    try {
      const run = runtime.prompt("Run the requested check once and report the result.", undefined, "a");
      await policyRequest;
      expect(requests).toHaveLength(0);
      admit();
      await run;
      expect(requests).toHaveLength(3);
      const sent = rows.filter(r => r.kind === "request");
      expect(sent.map(r => r.attempt)).toEqual([1, 2, 3]);
      for (let i = 0; i < sent.length; i++) {
        const trace = JSON.parse(sent[i]!.body);
        expect(trace.source).toBe("http-body");
        expect(trace.payload.model).toBe(requests[i]!.model);
        expect(trace.payload.max_output_tokens).toBe(requests[i]!.max_output_tokens);
      }
      expect(rows.some(r => r.attempt === 1 && r.kind === "error")).toBe(true);
      expect(rows.filter(r => r.kind === "stream" && r.attempt === 2).map(r => JSON.parse(r.body).text)).toEqual([answer]);
      expect(rows.filter(r => r.kind === "response" && r.attempt === 2).map(r => JSON.parse(r.body))).toContainEqual(expect.objectContaining({
        source: "provider-event", frame: expect.objectContaining({ type: "response.output_item.done", item: expect.objectContaining({ content: [{ type: "output_text", text: "" }] }) }),
      }));
      const call = rows.find(r => r.kind === "toolCall"), result = rows.find(r => r.kind === "toolResult");
      expect(call?.attempt).toBe(2);
      expect(JSON.parse(call!.body)).toMatchObject({ name: "Bash", arguments: { command: "printf checked" } });
      expect(JSON.parse(result!.body)).toMatchObject({ callId: JSON.parse(call!.body).callId, isError: false });
      expect(result?.body).toContain("Checked once.");
      const actualReplay = (requests[2]!.input as { type: string; call_id: string; output?: unknown }[]).find(v => v.type === "function_call_output");
      expect(actualReplay).toBeDefined();
      expect(JSON.stringify(actualReplay)).toContain(key);
      expect(JSON.parse(sent[2]!.body).payload.input).toContainEqual(expect.objectContaining({ type: "function_call_output", call_id: actualReplay!.call_id }));
      expect(sent[2]!.body).toContain("Checked once.");
      expect(JSON.stringify(rows)).not.toContain(key);
      expect(new Set(rows.map(r => r.id)).size).toBe(rows.length);
      expect(rows.some(r => r.kind === "raw" && r.attempt === 3)).toBe(true);
      await runtime.prompt("Acknowledge.", undefined, "b");
      expect(requests).toHaveLength(4);
      expect(rows.every(r => r.turnId === "a" && r.sessionId === sessionId)).toBe(true);
      expect(targets).toEqual([{ sessionId, turnId: "a" }, { sessionId, turnId: "b" }]);
    } finally {
      admit(); await runtime.dispose(); server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }, 15000);
});
