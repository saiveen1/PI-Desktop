import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire, register } from "node:module";
import test from "node:test";
import ts from "typescript";
import * as shared from "@pi-desktop/shared";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const require = createRequire(import.meta.url);
function sessionFixture(options = {}) {
  const source = readFileSync(new URL("../electron/main/ipc/session-ipc.ts", import.meta.url), "utf8");
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const module = { exports: {} };
  new Function("require", "exports", "module", code)(id => {
    if (id === "@pi-desktop/shared") return shared;
    if (id.startsWith("node:")) return require(id);
    if (id === "electron") return { shell: {} };
    if (["../importers", "../services/session-collaboration", "../services/session-search", "../bootstrap/remote-hosts.js"].includes(id)) return {};
    throw Error(`Unexpected dependency ${id}`);
  }, module.exports, module);
  const handlers = new Map(), writes = [];
  const host = { async call(method, input) {
    writes.push([method, input]);
    if (method === "session.configure") return { session: { id: input.id, observerMode: input.observerMode ?? "off", mode: input.mode } };
    throw Error(`Unexpected RPC ${method}`);
  } };
  module.exports.registerSessionIpc({ registrar: { handle: (name, handler) => handlers.set(name, handler) },
    getHost: () => host, getSidecar: () => null, activeTurns: options.activeTurns ?? new Map(), sessionProjects: new Map(),
    cancelEndlessContinuation: options.cancel ?? (() => {}),
    modeCatalog: { snapshotFor: options.snapshotFor ?? (async () => undefined) }, sessionCapabilityContext: async () => ({ providers: [], defaults: {} }),
    enrichSession: session => session, plugins: { broadcastEvent() {} },
  });
  return { configure: handlers.get(shared.IPC.invoke.sessionConfigure), writes };
}

test("turning Endless off fences dispatch immediately without rewriting an active mode snapshot", async () => {
  const events = [];
  const f = sessionFixture({ activeTurns: new Map([["s", "turn"]]), cancel: id => events.push(id),
    snapshotFor: () => { throw Error("revocation must not reload the current mode"); } });
  const result = f.configure("s", { mode: "review", observerMode: "off" });
  assert.deepEqual(events, ["s"]);
  assert.equal((await result).session.observerMode, "off");
  assert.deepEqual(f.writes, [["session.configure", { id: "s", mode: "review", observerMode: "off" }]]);
});

test("revocation fences an idle handoff too, without special-casing unrelated configuration", async () => {
  const events = [];
  const f = sessionFixture({ cancel: id => events.push(`cancel:${id}`), snapshotFor: async mode => { events.push(mode); } });
  await f.configure("s", { mode: "agent", observerMode: "off" });
  assert.equal(events[0], "cancel:s");
  events.length = 0;
  await f.configure("s", { mode: "agent", observerMode: "endless" });
  assert.deepEqual(events, ["agent"]);
});

test("local configuration preserves the requested Observer mode through the real IPC handler", async () => {
  const f = sessionFixture();
  for (const observerMode of ["off", "endless", "guard"]) {
    const result = await f.configure("session", { mode: "agent", observerMode });
    assert.equal(result.session.observerMode, observerMode);
    assert.deepEqual(f.writes.at(-1), ["session.configure", { id: "session", mode: "agent", observerMode }]);
  }
  await f.configure("session", { mode: "plan" });
  assert.equal(Object.hasOwn(f.writes.at(-1)[1], "observerMode"), false);
});

test("local configuration forwards numeric cap and special null without coercing omission", async () => {
  const canceled = [];
  const f = sessionFixture({ cancel: id => canceled.push(id) });
  for (const observerMaxContinuations of [1, 100, null]) {
    const patch = { mode: "agent", observerMode: "off", observerMaxContinuations };
    await f.configure("session", patch);
    assert.deepEqual(f.writes.at(-1), ["session.configure", { id: "session", ...patch }]);
  }
  assert.deepEqual(canceled, [], "cap patches are not revocation-only requests");
  await f.configure("session", { mode: "plan" });
  assert.equal(Object.hasOwn(f.writes.at(-1)[1], "observerMaxContinuations"), false);
});

test("store sends an explicit reset only while idle and uses the acknowledged summary", async t => {
  const { createSessionSlice } = await import("../src/stores/slices/session-slice.ts");
  const { createSessionCoordination } = await import("../src/stores/runtime/session-coordination.ts");
  const { createSessionRuntime } = await import("../src/stores/runtime/session-runtime.ts");
  const { api } = await import("../src/lib/api.ts");
  const summary = { id: "target", mode: "agent", observerMode: "guard" };
  let state = { activeSessionId: "other", sessions: [{ ...summary, observerMaxContinuations: 7 }], runningSessions: { target: true }, pendingPlans: {}, sessionMeta: {}, planningStates: {}, retainedTranscripts: {} };
  const access = { get: () => state, set: patch => { state = { ...state, ...(typeof patch === "function" ? patch(state) : patch) }; } };
  const runtime = createSessionRuntime(access);
  const store = createSessionSlice({ ...access, runtime, ...createSessionCoordination({ ...access, runtime }) });
  const write = t.mock.method(api, "configureSession", async () => ({ session: summary }));
  const reset = { mode: "agent", observerMaxContinuations: null };
  await store.configureActiveSession(reset, "target");
  assert.equal(write.mock.callCount(), 0);
  assert.equal(runtime.pendingSessionConfigurations.size, 0);
  assert.equal(state.sessions[0].observerMaxContinuations, 7);
  delete state.runningSessions.target;
  await store.configureActiveSession(reset, "target");
  assert.deepEqual(write.mock.calls[0].arguments, ["target", reset]);
  assert.equal(Object.hasOwn(state.sessions[0], "observerMaxContinuations"), false);
});

test("invalid explicit mode and native configuration never reach Host", async () => {
  const f = sessionFixture();
  for (const observerMode of [null, true, "auto", "observe", [], 1]) await assert.rejects(f.configure("session", { mode: "agent", observerMode }), /observerMode is invalid/);
  await assert.rejects(f.configure("native-pi:session", { mode: "agent", observerMode: "guard" }));
  assert.equal(f.writes.length, 0);
});

test("remote bridge rejects Observer instead of silently dropping local consent", async () => {
  const { createRemoteBackend } = await import("../electron/main/remote/remote-backend.ts");
  const { makeRemoteSessionId } = await import("../electron/main/remote/backend-router.ts");
  const calls = [];
  const backend = createRemoteBackend({ hostKey: "remote", client: { request: async (...args) => { calls.push(args); throw Error("must not contact remote"); } } });
  for (const observerMode of ["off", "endless", "guard"]) {
    await assert.rejects(backend.invoke(shared.IPC.invoke.sessionConfigure, [makeRemoteSessionId("remote", "session"), { mode: "agent", observerMode }]), /Observer Guard/);
  }
  for (const observerMaxContinuations of [6, null]) {
    await assert.rejects(backend.invoke(shared.IPC.invoke.sessionConfigure, [makeRemoteSessionId("remote", "session"), { mode: "agent", observerMaxContinuations }]), /Observer Guard/);
  }
  assert.deepEqual(calls, []);
});
