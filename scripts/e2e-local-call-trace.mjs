// Candidate runtime + real Host RPC and SQLite; synthetic fetch, isolated profile.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DesktopAgentRuntime } from "../packages/agent-runtime/dist/runtime.js";
import { Host, resolveHostBinary } from "./e2e/host.mjs";

const data = await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(), "pi-trace-"));
const host = new Host(resolveHostBinary(), data, { quiet: true });
const original = globalThis.fetch;
let runtime;
try {
  await host.start();
  const { session: { id: sessionId } } = await host.call("session.create", { title: "Call trace fixture", mode: "agent" });
  const targets = [];
  const wire = [];
  const reports = new Map();
  globalThis.fetch = async (_url, init) => {
    wire.push(JSON.parse(init.body));
    return new Response('data: {"choices":[{"index":0,"delta":{"content":"Fixture answer."},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', { headers: { "content-type": "text/event-stream" } });
  };
  runtime = new DesktopAgentRuntime({ sessionId, mode: "agent", thinkingLevel: "off",
    provider: { id: "fixture", name: "Fixture", vendorKey: "deepseek", modelId: "deepseek-fixture", apiKey: "fixture-private-credential",
      apiStyle: "chat_completions", baseUrl: "https://fixture.invalid/v1" },
    commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
    host: { call: async (method, params) => {
      if (method === "provider.delegationSnapshot") return undefined;
      const result = await host.call(method, params);
      if (method === "session.appendCallTrace" && result.ok) reports.get(params.turnId)?.(params.kind);
      return result;
    } }, onEvent() {},
  });
  for (const mode of ["default", "armed", "disabled"]) {
    if (mode === "armed") await host.call("settings.set", { callTrace: { rawNextTurn: true } });
    if (mode === "disabled") await host.call("settings.set", { callTrace: { enabled: false } });
    const { turnId } = await host.call("session.beginTurn", { sessionId });
    const target = { sessionId, turnId };
    targets.push(target);
    const kinds = new Set(mode === "disabled" ? [] : ["request", "stream", "response", ...(mode === "armed" ? ["raw"] : [])]);
    let ack;
    const captured = new Promise(resolve => { ack = resolve; });
    reports.set(turnId, kind => { kinds.delete(kind); if (!kinds.size) ack(); });
    const prompt = `Fixture prompt: ${mode}`;
    await runtime.prompt(prompt, undefined, turnId);
    assert.ok(JSON.stringify(wire.at(-1)).includes(prompt));
    if (kinds.size) {
      let timer;
      try { await Promise.race([captured, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`Missing capture acknowledgements: ${[...kinds]}`)), 5000); })]); }
      finally { clearTimeout(timer); }
    }
    await host.call("session.endTurn", { turnId, status: "completed", createNotification: false });
    console.log(`Settled ${mode} turn with the expected capture policy`);
  }
  assert.equal(wire.length, 3);
  await runtime.dispose(); runtime = undefined;
  await host.restart();
  for (const [i, target] of targets.entries()) {
    const { entries } = await host.call("session.listCallTrace", target);
    assert.ok(entries.every(e => !("body" in e)));
    assert.equal(entries.some(e => e.kind === "raw"), i === 1);
    if (i === 2) { assert.deepEqual(entries, []); continue; }
    for (const [kind, marker] of [["request", "Fixture prompt:"], ["stream", "Fixture answer."], ["response", "Fixture answer."]]) {
      const selected = entries.filter(e => e.kind === kind);
      assert.ok(selected.length, kind);
      const bodies = await Promise.all(selected.map(e => host.call("session.readCallTrace", { ...target, id: e.id })));
      assert.ok(bodies.some(b => b.body?.includes(marker)), kind);
      assert.ok(bodies.every(b => !b.body?.includes("fixture-private-credential")));
    }
  }
  assert.equal((await host.call("settings.get")).callTrace.rawNextTurn, false);
  console.log("Reopened candidate Host: scoped directories, lazy bodies and one-shot consumption verified");
} finally {
  globalThis.fetch = original;
  await runtime?.dispose();
  await host.stop();
  await rm(data, { recursive: true, force: true });
}
