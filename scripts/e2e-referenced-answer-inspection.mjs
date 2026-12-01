// Run with node --experimental-transform-types. Real Host, Main prompt handler,
// sidecar and loopback model; only the UI submit and renderer event sink are fixtures.
import assert from "node:assert/strict";
import { register } from "node:module";
import { createServer } from "node:http";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { IPC, formatAnswerTraceLink } from "../packages/shared/dist/index.js";
import { AgentSidecar } from "../packages/host-runtime/dist/agent-sidecar.js";
import { Host, resolveHostBinary } from "./e2e/host.mjs";
import { createSession, beginTurn, endTurn } from "./e2e/session.mjs";
import { builtinModeRuns } from "../apps/desktop/test/helpers/builtin-mode-runs.mjs";
register(new URL("../apps/desktop/test/helpers/ts-import-hooks.mjs", import.meta.url));
const { registerAgentIpc } = await import("../apps/desktop/electron/main/ipc/agent-ipc.ts");
const { createAnswerInspectionGrant } = await import("../apps/desktop/electron/main/answer-inspection-grant.ts");

const root = await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(), "pi-inspect-answer-"));
const project = join(root, "project");
await mkdir(project);
const host = new Host(resolveHostBinary(), join(root, "data"), { quiet: true });
const requests = [], outcomes = [];
const tool = "InspectReferencedAnswer", chosenField = "SELECTED_FINISH_MARKER", hidden = "UNRELATED_PAYLOAD_MARKER", sibling = "OTHER_TURN_MARKER";
let handle, sidecar, trusted = true;
const server = createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  const wire = JSON.parse(body); requests.push(wire);
  const texts = wire.messages.map(m => typeof m.content === "string" ? m.content : JSON.stringify(m.content)).join("\n");
  handle ??= texts.match(/Handle:\s*"([\da-f-]{36})"/i)?.[1];
  const args = requests.length === 1 && handle ? { handle, view: "directory" } : requests.length === 2 && handle
    ? { handle, view: "entry", entryId: "saved-event", pointer: "/payload/finish" } : null;
  const delta = args ? { role: "assistant", tool_calls: [{ index: 0, id: `check-${requests.length}`, type: "function", function: { name: tool, arguments: JSON.stringify(args) } }] }
    : { role: "assistant", content: "Investigation complete." };
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const [value, finish] of [[delta, null], [{}, args ? "tool_calls" : "stop"]]) res.write(`data: ${JSON.stringify({ id: "fixture", model: "fixture", choices: [{ index: 0, delta: value, finish_reason: finish }] })}\n\n`);
  res.end("data: [DONE]\n\n");
});
try {
  await host.start();
  const src = await createSession(host, project, "Referenced"), dest = await createSession(host, project, "Investigator");
  const seed = async (id, content) => {
    const turnId = await beginTurn(host, src.id);
    await host.call("session.appendMessage", { sessionId: src.id, turnId, message: { id, turnId, role: "assistant", content, status: "complete", createdAt: new Date().toISOString() } });
    await host.call("session.callTracePolicy", { sessionId: src.id, turnId });
    await host.call("session.appendCallTrace", { sessionId: src.id, turnId, id: "saved-event", kind: "response", attempt: 1, at: Date.now(), state: "complete", format: "json", body: JSON.stringify({ source: "provider-event", payload: { finish: chosenField, history: hidden.repeat(1000) } }) });
    await endTurn(host, turnId);
  };
  await seed("selected", "Selected answer preview."); await seed("sibling", sibling);
  await host.call("settings.set", { callTrace: { allowReferencedInspection: true } });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const provider = { id: "fixture", name: "Fixture", modelId: "fixture", apiStyle: "chat_completions", baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: "fixture-key" };
  sidecar = new AgentSidecar({ launch: { command: process.execPath, args: [fileURLToPath(new URL("../packages/agent-runtime/dist/sidecar.js", import.meta.url))], cwd: project }, onStderr() {} });
  sidecar.setHost({ call: host.call.bind(host), onNotification: () => () => {}, onExit: () => () => {} });
  const handlers = new Map(), active = new Map();
  let finished, complete;
  const settle = new Map();
  sidecar.onNotification((method, e) => {
    if (method !== "agent.event") return;
    if (e.event.type === "tool_end") outcomes.push(e.event);
    if (e.event.type === "agent_end" || e.event.type === "error") finished(e.event.type);
  });
  registerAgentIpc({ registrar: { handle: (name, fn) => handlers.set(name, fn) }, modeRuns: builtinModeRuns,
    getHost: () => host, getSidecar: () => sidecar, getAgentHostBridge: () => null,
    openAnswerInspection: (_req, ...args) => trusted ? createAnswerInspectionGrant(...args) : undefined,
    waitForInspectionSettlement: (_session, turn) => new Promise(resolve => settle.set(turn, resolve)),
    dataDir: host.dataDir, activeTurns: active, activeTurnUsages: new Map(), completionNoticeTurns: new Set(),
    isTurnDispatchable: (s, t) => active.get(s) === t, recordTurnStart() {}, setNotificationViewingSessionId() {},
    async acquireSessionOperation() { return () => {}; }, emitAgentEvent() {}, logger: { app() {} },
    async finishTurn(s, _, __, { turnId }) { active.delete(s); settle.get(turnId)?.(); await endTurn(host, turnId, "error"); },
    async resolveAgentRuntimeLaunch(sessionId) { return { providerId: provider.id, modelId: provider.modelId, projectPath: project,
      sidecarParams: { sessionId, mode: "agent", projectPath: project, thinkingLevel: "off", provider, commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true } } }; },
  });
  const prompt = async content => {
    complete = new Promise(resolve => { finished = resolve; });
    const { accepted, turnId } = await handlers.get(IPC.invoke.agentPrompt)({ sessionId: dest.id, content });
    assert.ok(accepted);
    let timer;
    try { assert.equal(await Promise.race([complete, new Promise((_, reject) => { timer = setTimeout(() => reject(Error("Synthetic provider turn did not settle")), 15000); })]), "agent_end"); }
    finally { clearTimeout(timer); active.delete(dest.id); settle.get(turnId)?.(); await endTurn(host, turnId); }
  };
  const link = formatAnswerTraceLink(src.id, "selected");
  await prompt(`Inspect this specific answer: ${link}`);
  assert.ok(handle, "exact reference must yield an opaque handle");
  assert.equal(requests.length, 3);
  assert.ok(requests[0].tools.some(t => t.function.name === tool));
  assert.ok(outcomes.length === 2 && outcomes.every(e => !e.isError));
  assert.ok(JSON.stringify(requests[1].messages.filter(m => m.role === "tool")).includes("saved-event"), "directory identifies the selected entry");
  const { session: persisted } = await host.call("session.get", { id: dest.id });
  const cards = persisted.messages.find(m => m.role === "user" && m.content.includes(link))?.attachments;
  assert.ok(cards?.some(a => a.kind === "session" && a.ref === src.id));
  assert.ok(!JSON.stringify(cards).includes(handle), "grant handles are not persisted in reference cards");
  assert.ok(JSON.stringify(requests[0]).includes("Selected answer preview."));
  assert.ok(!JSON.stringify(requests.slice(0, 2)).includes(chosenField));
  assert.ok(JSON.stringify(requests[2]).includes(chosenField));
  assert.ok(!JSON.stringify(requests).includes(hidden) && !JSON.stringify(requests).includes(sibling));
  console.log("PASS: exact answer preview -> selected turn directory -> one field; unrelated markers never sent");
  trusted = false;
  await prompt(`An internal caller repeats ${link}`);
  assert.ok(!requests.at(-1).tools.some(t => t.function.name === tool));
  assert.equal(outcomes.length, 2);
  console.log("PASS: reused runtime does not grant an internal follow-up inspection rights");
} finally {
  await sidecar?.dispose();
  server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  await host.stop(); await rm(root, { recursive: true, force: true });
}
