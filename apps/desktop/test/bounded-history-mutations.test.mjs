import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import test from "node:test";
import ts from "typescript";
import { register } from "node:module";
import { ErrorCodes } from "../../../packages/shared/src/errors.ts";
import { IPC, IPC_WHITELIST } from "../../../packages/shared/src/protocol.ts";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const transcript = await import("../src/lib/session-transcript.ts");
const safety = await import("../src/lib/remote-session-safety.ts");
const permissions = await import("../src/lib/pending-permissions.ts");
const smartStop = await import("../src/lib/composer-smart-stop.ts");
const composerCompaction = await import("../src/stores/runtime/composer-compaction.ts");
function load(relative, imports, globals = {}) {
  const source = fs.readFileSync(new URL(relative, import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } });
  const module = { exports: {} };
  new Function("require", "exports", "module", ...Object.keys(globals), outputText)((id) => {
    assert.ok(Object.hasOwn(imports, id), `unexpected dependency: ${id}`);
    return imports[id];
  }, module.exports, module, ...Object.values(globals));
  return module.exports;
}
const row = (id, role) => ({ id, role, content: id, status: "complete" });
const previous = [row("u1", "user"), row("t1", "tool"), row("a1", "assistant"), row("u2", "user"), row("a2", "assistant")];
function harness(overrides = {}) {
  let state = { activeSessionId: "s", isRunning: false, messages: [...previous], sessions: [{ id: "s", source: "desktop" }], sessionHistory: {}, retainedTranscripts: {}, pendingPermissions: {}, runningSessions: {}, ...overrides.state };
  const calls = [];
  const api = {
    deleteSessionMessage: async (input) => { calls.push(["delete", input]); return { ok: true, deleted: true, deletedCount: 3 }; },
    activateSessionRevision: async (input) => { calls.push(["activate", input]); return { messages: previous }; },
    retractPendingSessionPrompt: async (input) => { calls.push(["retract", input]); return { ok: true, retracted: true, removedCount: 1 }; },
    abort: async () => {}, ...overrides.api,
  };
  const runtime = { loadFullSessionMessages: async () => previous, cacheSessionTranscript() {}, sessionTranscriptCache: new Map(), submittedComposerDrafts: new Map(), ...overrides.runtime };
  const { createTranscriptSlice } = load("../src/stores/slices/transcript-slice.ts", {
    i18next: { default: { t: (key) => key } }, "../../lib/api": { api },
    "../../lib/remote-session-safety": safety, "@pi-desktop/shared": {},
    "../../lib/composer-smart-stop": smartStop, "../../lib/pending-permissions": permissions,
    "../runtime/composer-compaction": composerCompaction,
    "../../lib/session-transcript": transcript, "../../lib/workspace-review": {},
    "../../lib/context-usage": { settleStoppedAssistantMetrics: (message) => message }, "../runtime/transcript-action": {},
  });
  const actions = createTranscriptSlice({ get: () => state, set: (update) => { state = { ...state, ...(typeof update === "function" ? update(state) : update) }; }, runtime, flushPendingSessionConfiguration: async () => {} });
  return { actions, calls, runtime, state: () => state, update: (next) => { state = { ...state, ...next }; } };
}
test("delete uses only the durable id and removes the entire user turn", async () => {
  const h = harness(); await h.actions.deleteMessage("u1");
  assert.deepEqual(h.calls, [["delete", { sessionId: "s", messageId: "u1" }]]);
  assert.deepEqual(h.state().messages.map((m) => m.id), ["u2", "a2"]);
});
test("failed delete rolls back and exposes the durable error", async () => {
  const h = harness({ api: { deleteSessionMessage: async () => { throw new Error("delete failed"); } } });
  await h.actions.deleteMessage("u1"); assert.deepEqual(h.state().messages, previous); assert.equal(h.state().error, "delete failed");
});
test("activation requests canonical prefix with no historical messages", async () => {
  const h = harness(); await h.actions.activateMessageRevision("u2", 1);
  assert.deepEqual(h.calls, [["activate", { sessionId: "s", rootUserId: "u2", revisionIndex: 1, requireCanonicalPrefix: true }]]);
});
for (const outcome of ["success", "exception", "reply_started"]) {
  test(`smart stop preserves durable state and drafts on ${outcome}`, async () => {
    const messages = previous.slice(0, 4);
    const submitted = { messageCountBeforeSend: 3, draft: { text: "second", fileReferences: [] } };
    const h = harness({ state: { messages, isRunning: true }, runtime: { loadFullSessionMessages: async () => messages, submittedComposerDrafts: new Map([["s", submitted]]) }, api: outcome === "success" ? {} : { retractPendingSessionPrompt: async () => { if (outcome === "exception") throw new Error("retract failed"); return { retracted: false, reason: outcome }; } } });
    await h.actions.abort();
    if (outcome === "success") {
      assert.deepEqual(h.calls, [["retract", { sessionId: "s", userMessageId: "u2" }]]);
      assert.equal(h.state().composerPrefill.text, "second"); assert.equal(await submitted.abortResolution, true);
      assert.deepEqual(h.state().messages.map((m) => m.id), ["u1", "t1", "a1"]);
    } else {
      assert.equal(h.state().messages.at(-1).id, "u2"); assert.equal(h.state().composerPrefill, undefined);
      assert.equal(h.runtime.submittedComposerDrafts.get("s"), submitted); assert.equal(await submitted.abortResolution, false); assert.ok(h.state().error);
    }
  });
}
const { registerSessionIpc } = load("../electron/main/ipc/session-ipc.ts", {
  electron: { shell: {} }, "node:fs": fs, "node:path": path, "@pi-desktop/shared": { ErrorCodes, IPC }, "../importers": {}, "../services/session-collaboration": {}, "../bootstrap/remote-hosts.js": {}, "../services/session-search": {},
});
function ipcHarness(pending = false, result = { ok: true }, { disposeError, activeTurns = new Map() } = {}) {
  const handlers = new Map(); const events = [];
  const host = { call: async (method, input) => { events.push([method, input]); return typeof result === "function" ? result(method) : result; } };
  registerSessionIpc({ registrar: { handle: (channel, handler) => handlers.set(channel, handler) }, getHost: () => host,
    getSidecar: () => ({ clearProjectInstructionRoot() {}, clearVendorAuthBindings() {}, call: async () => { events.push(["dispose"]); if (disposeError) throw disposeError; } }), activeTurns,
    persistenceOutbox: { prepareSessionMutation: async (id) => { events.push(["strict-drain", id]); if (pending) throw new Error("pending write"); }, prepareSessionReplacement: async () => { events.push(["replacement-drain"]); } },
    acquireSessionOperation: async () => { events.push(["lock"]); return () => events.push(["release"]); },
    beginTranscriptRewrite: () => { events.push(["fence"]); return { commit: () => events.push(["commit"]), rollback: () => events.push(["rollback"]) }; }, sessionProjects: new Map(), logger: {}, plugins: {},
  });
  return { events, invoke: (channel, input) => { assert.equal(typeof handlers.get(IPC.invoke[channel]), "function"); return handlers.get(IPC.invoke[channel])(input); } };
}
for (const [channel, method, input] of [
  ["sessionEditTurnContext", "session.editTurnContext", { sessionId: "s", anchorMessageId: "a2", expectedRevision: "revision", edits: [{ messageId: "a1", contextOverride: { version: 1, excludeContent: true } }] }],
  ["sessionEditAssistantReply", "session.editAssistantReply", { sessionId: "s", messageId: "a2", expectedContent: "old", content: "  corrected\n" }],
  ["sessionDeleteMessage", "session.deleteMessage", { sessionId: "s", messageId: "u1" }],
  ["sessionRetractPendingPrompt", "session.retractPendingPrompt", { sessionId: "s", userMessageId: "u2", turnId: "turn" }],
  ["sessionActivateRevision", "session.activateRevision", { sessionId: "s", rootUserId: "u1", revisionIndex: 2, requireCanonicalPrefix: true }],
]) {
  test(`${channel} strictly drains before host mutation under rewrite fence`, async () => {
    const h = ipcHarness(); assert.ok(IPC_WHITELIST.has(IPC.invoke[channel])); await h.invoke(channel, input);
    assert.deepEqual(h.events, [["lock"], ["fence"], ["strict-drain", "s"], ["dispose"], [method, input], ["commit"], ["release"]]);
  });
  test(`${channel} refuses mutation on strict drain failure`, async () => {
    const h = ipcHarness(true); await assert.rejects(h.invoke(channel, input), /pending write/);
    assert.deepEqual(h.events, [["lock"], ["fence"], ["strict-drain", "s"], ["rollback"], ["release"]]);
  });
}
test("trace directory and body reads require exact local targets and never rewrite history", async () => {
  const h = ipcHarness();
  const target = { sessionId: "s", turnId: "t" };
  const body = { ...target, id: "event" };
  for (const [channel, input] of [["sessionListCallTrace", target], ["sessionReadCallTrace", body]]) {
    assert.ok(IPC_WHITELIST.has(IPC.invoke[channel]));
    for (const patch of [{ sessionId: "remote:h:s" }, { sessionId: "native-pi:s" }, { turnId: "" }, { extra: true }]) {
      await assert.rejects(h.invoke(channel, { ...input, ...patch }));
    }
    await h.invoke(channel, input);
  }
  await assert.rejects(h.invoke("sessionReadCallTrace", target));
  assert.deepEqual(h.events, [["session.listCallTrace", target], ["session.readCallTrace", body]]);
});
test("turn context reads are data-only and saves fail closed on old-runtime disposal", async () => {
  const h = ipcHarness(false, { snapshot: { revision: "v1" } });
  const target = { sessionId: "s", anchorMessageId: "a2" };
  assert.deepEqual(await h.invoke("sessionGetTurnContext", target), { snapshot: { revision: "v1" } });
  assert.deepEqual(h.events, [["session.getTurnContext", target]]);
  const busy = ipcHarness(false, undefined, { disposeError: new Error("old context still active") });
  await assert.rejects(busy.invoke("sessionEditTurnContext", { ...target, expectedRevision: "v1", edits: [] }), /old context still active/);
  assert.ok(!busy.events.some(([method]) => method === "session.editTurnContext"));
});
test("turn context rejects invalid targets and shapes before starting a mutation", async () => {
  const h = ipcHarness();
  const request = { sessionId: "s", anchorMessageId: "a2", expectedRevision: "v1", edits: [] };
  for (const patch of [{ anchorMessageId: "" }, { expectedRevision: "" }, { edits: null }, { restore: "yes" }]) {
    await assert.rejects(h.invoke("sessionEditTurnContext", { ...request, ...patch }), { errorCode: "INVALID_ARGUMENT" });
  }
  await assert.rejects(h.invoke("sessionGetTurnContext", { sessionId: "native-pi:s", anchorMessageId: "a2" }), { errorCode: "INVALID_ARGUMENT" });
  await assert.rejects(h.invoke("sessionEditTurnContext", { ...request, sessionId: "remote:h:s" }), { errorCode: "CAPABILITY_UNAVAILABLE" });
  assert.deepEqual(h.events, []);
});
for (const thinkingContext of ["reply", "turn", "keep"]) {
  test(`reply edit forwards ${thinkingContext} and returns authoritative thinking updates`, async () => {
    const result = { ok: true, thinkingContextUpdates: [{ messageId: "a1", excludeThinkingFromContext: thinkingContext !== "keep" }] };
    const h = ipcHarness(false, result);
    const input = { sessionId: "s", messageId: "a2", expectedContent: "answer", content: "answer", thinkingContext };
    assert.deepEqual(await h.invoke("sessionEditAssistantReply", input), result);
    assert.deepEqual(h.events.find(([method]) => method === "session.editAssistantReply"), ["session.editAssistantReply", input]);
  });
}
test("paged edits reject malformed or wider selections before releasing the warm runtime", async () => {
  const h = ipcHarness();
  const request = { sessionId: "s", anchorMessageId: "a2", expectedRevision: "v1", edits: [] };
  const view = { offset: 0, messageId: "a2" };
  for (const patch of [{ view: null }, { view: "adaptive" }, { view: { offset: -1 } },
    { view: { offset: 0.5 } }, { view: { ...view, extra: true } }, { view: { ...view, messageId: " " } },
    { view, restore: true }, { view, excludeHistoryThinking: true },
    { view, edits: [{ messageId: "a1", contextOverride: null }] }]) {
    await assert.rejects(h.invoke("sessionEditTurnContext", { ...request, ...patch }), { errorCode: "INVALID_ARGUMENT" });
  }
  assert.deepEqual(h.events, []);
  await h.invoke("sessionGetTurnContext", { sessionId: "s", anchorMessageId: "a2", view: "adaptive" });
  await h.invoke("sessionEditTurnContext", { ...request, view });
  assert.deepEqual(h.events.find(([method]) => method === "session.editTurnContext")[1].view, view);
});
test("history context options are separately validated and forwarded without changing defaults", async () => {
  const input = { sessionId: "s", anchorMessageId: "a2", expectedRevision: "v1", edits: [] };
  const h = ipcHarness();
  for (const key of ["excludeHistoryThinking", "excludePreviousTurns"]) {
    for (const value of [null, "true", 1, []]) {
      await assert.rejects(h.invoke("sessionEditTurnContext", { ...input, [key]: value }), { errorCode: "INVALID_ARGUMENT" });
    }
  }
  assert.deepEqual(h.events, [], "malformed options must not discard the warm runtime");
  for (const fields of [{}, { excludeHistoryThinking: false }, { excludeHistoryThinking: true },
    { excludePreviousTurns: false }, { excludePreviousTurns: true }, { excludePreviousTurns: true, excludeHistoryThinking: true }]) {
    const request = { ...input, ...fields };
    await h.invoke("sessionEditTurnContext", request);
    assert.deepEqual(h.events.findLast(([method]) => method === "session.editTurnContext"), ["session.editTurnContext", request]);
  }
});
test("reply edit rejects malformed thinking context choices before draining or writing", async () => {
  const h = ipcHarness();
  for (const thinkingContext of [null, 1, [], "all", ""]) {
    await assert.rejects(h.invoke("sessionEditAssistantReply", {
      sessionId: "s", messageId: "a", expectedContent: "old", content: "new", thinkingContext,
    }), { errorCode: "INVALID_ARGUMENT" });
  }
  assert.deepEqual(h.events, []);
});
test("editing fails closed if the old model context cannot be discarded", async () => {
  const h = ipcHarness(false, undefined, { disposeError: new Error("runtime still warm") });
  await assert.rejects(h.invoke("sessionEditAssistantReply", { sessionId: "s", messageId: "a", expectedContent: "old", content: "new" }), /runtime still warm/);
  assert.deepEqual(h.events, [["lock"], ["fence"], ["strict-drain", "s"], ["dispose"], ["rollback"], ["release"]]);
});
test("a reply edit rejects unsupported targets, malformed text and a running turn before rewriting", async () => {
  const h = ipcHarness(false, undefined, { activeTurns: new Map([["s", "turn"]]) });
  const req = { sessionId: "s", messageId: "a", expectedContent: "old", content: "new" };
  for (const [patch, errorCode] of [
    [{ sessionId: "native-pi:parent" }, "INVALID_ARGUMENT"], [{ sessionId: "remote:host:s" }, "CAPABILITY_UNAVAILABLE"],
    [{ expectedContent: null }, "INVALID_ARGUMENT"], [{ content: "  " }, "INVALID_ARGUMENT"], [{}, "AGENT_BUSY"],
  ]) await assert.rejects(h.invoke("sessionEditAssistantReply", { ...req, ...patch }), { errorCode });
  assert.deepEqual(h.events, [["lock"], ["release"]]);
});
test("legacy replace and explicit prefix activation retain old wire shapes", async () => {
  const h = ipcHarness(); await h.invoke("sessionReplaceMessages", { sessionId: "s", messages: previous });
  await h.invoke("sessionActivateRevision", { sessionId: "s", rootUserId: "u2", revisionIndex: 1, prefix: previous });
  assert.deepEqual(h.events.find(([kind]) => kind === "session.replaceMessages"), ["session.replaceMessages", { sessionId: "s", messages: previous }]);
  assert.deepEqual(h.events.find(([kind]) => kind === "session.activateRevision"), ["session.activateRevision", { sessionId: "s", rootUserId: "u2", revisionIndex: 1, prefix: previous }]);
});

test("failed optimistic delete preserves unrelated callbacks received while awaiting the host", async () => {
  let h;
  const late = row("a3", "assistant");
  h = harness({ api: { deleteSessionMessage: async () => { h.update({ messages: [...h.state().messages, late] }); throw new Error("delete failed"); } } });
  await h.actions.deleteMessage("u1");
  assert.deepEqual(h.state().messages.map((message) => message.id), [...previous.map((message) => message.id), "a3"]);
});

test("activation does not overwrite a prompt admitted while its response is pending", async () => {
  let h;
  h = harness({ api: { activateSessionRevision: async () => {
    h.update({ isRunning: true, messages: [...h.state().messages, row("u3", "user")] });
    return { messages: previous };
  } } });
  await h.actions.activateMessageRevision("u2", 1);
  assert.equal(h.state().messages.at(-1).id, "u3");
});

test("smart stop refuses a different pending user projected during its reload", async () => {
  const messages = previous.slice(0, 4);
  const submitted = { messageCountBeforeSend: 3, draft: { text: "second", fileReferences: [] } };
  let h;
  h = harness({ state: { messages, isRunning: true }, runtime: {
    loadFullSessionMessages: async () => { const next = [...messages, row("u3", "user")]; h.update({ messages: next }); return next; },
    submittedComposerDrafts: new Map([["s", submitted]]),
  } });
  await h.actions.abort();
  assert.deepEqual(h.calls, []);
  assert.equal(h.state().messages.at(-1).id, "u3");
  assert.equal(h.state().isRunning, true, "the old abort cannot stop the newer user turn");
  assert.equal(h.state().composerPrefill, undefined);
  assert.equal(await submitted.abortResolution, false);
});

test("refused conditional retraction rolls back its fence so late old-turn callbacks survive", async () => {
  const h = ipcHarness(false, { ok: true, retracted: false, reason: "reply_started" });
  const result = await h.invoke("sessionRetractPendingPrompt", { sessionId: "s", userMessageId: "u2" });
  assert.equal(result.retracted, false);
  assert.deepEqual(h.events.slice(-2), [["rollback"], ["release"]]);
});

test("new ID mutations preserve the existing remote read-only capability boundary", () => {
  const { guardRemoteInvocation } = load("../src/lib/remote-ipc-safety.ts", {
    "@pi-desktop/shared": { IPC }, i18next: { default: { t: () => "Remote history is read-only" } },
  });
  for (const channel of [IPC.invoke.sessionGetTurnContext, IPC.invoke.sessionEditTurnContext, IPC.invoke.sessionEditAssistantReply, IPC.invoke.sessionDeleteMessage, IPC.invoke.sessionRetractPendingPrompt]) {
    assert.throws(() => guardRemoteInvocation(channel, { sessionId: "remote:host:session", messageId: "m" }), { code: "CAPABILITY_UNAVAILABLE" });
    assert.doesNotThrow(() => guardRemoteInvocation(channel, { sessionId: "local-session", messageId: "m" }));
  }
});

test("merged delegation and review channels preserve the remote read-only boundary", () => {
  const { guardRemoteInvocation } = load("../src/lib/remote-ipc-safety.ts", {
    "@pi-desktop/shared": { IPC }, i18next: { default: { t: () => "Remote history is read-only" } },
  });
  for (const channel of [
    IPC.invoke.agentRetrySubagent,
    IPC.invoke.workspaceReviewRollback,
    IPC.invoke.workspaceReviewTurns,
    IPC.invoke.workspaceReviewChanges,
    IPC.invoke.workspaceReviewContext,
    IPC.invoke.workspaceReviewOpenFile,
    IPC.invoke.workspaceReviewRollbackFile,
  ]) {
    assert.equal(typeof channel, "string");
    assert.throws(() => guardRemoteInvocation(channel, { sessionId: "remote:host:session" }), { code: "CAPABILITY_UNAVAILABLE" });
    assert.doesNotThrow(() => guardRemoteInvocation(channel, { sessionId: "local-session" }));
  }
});

test("the real store/API/preload/IPC path uploads bounded ids with more than 64 MiB retained history", async () => {
  const huge = [...previous];
  huge[1] = { ...huge[1], content: "A".repeat(65 * 1024 * 1024) };
  const wire = [];
  const ipc = ipcHarness(false, (method) => method === "session.activateRevision"
    ? { messages: huge }
    : { ok: true, deleted: true, deletedCount: 2, retracted: true, removedCount: 1 });
  let bridge;
  const shared = { ErrorCodes, IPC, IPC_WHITELIST };
  load("../electron/preload/index.ts", {
    electron: { contextBridge: { exposeInMainWorld: (_name, value) => { bridge = value; } }, webUtils: {}, ipcRenderer: { invoke: async (channel, input) => {
      wire.push(JSON.stringify({ channel, input }));
      const key = Object.keys(IPC.invoke).find((key) => IPC.invoke[key] === channel);
      assert.ok(["sessionEditAssistantReply", "sessionDeleteMessage", "sessionRetractPendingPrompt", "sessionActivateRevision"].includes(key));
      return { ok: true, data: await ipc.invoke(key, input) };
    } } }, "@pi-desktop/shared": shared, "@pi-desktop/shared/protocol": shared,
    "../performance-heartbeat": load("../electron/performance-heartbeat.ts", {}),
    "../composer-file-selection": load("../electron/composer-file-selection.ts", {}),
    // Boot-animation descriptor decoding (D679); no argument, nothing to read.
    "@pi-desktop/shared/startup-animation": { decodeStartupAnimationArgument: () => null },
  });
  const { api } = load("../src/lib/api.ts", {
    "@pi-desktop/shared": shared, "./plan-history": {}, "./remote-session-safety": safety,
    "./remote-ipc-safety": { guardRemoteInvocation() {} },
  }, { window: { piDesktop: bridge } });
  const h = harness({ state: { messages: huge }, runtime: { loadFullSessionMessages: async () => huge }, api });
  await h.actions.deleteMessage("u2");
  assert.equal(wire.length, 1);
  assert.ok(Buffer.byteLength(wire[0]) < 256);
  assert.equal(h.state().messages[1].content, huge[1].content);
  assert.deepEqual(h.state().messages.map((message) => message.id), ["u1", "t1", "a1"]);
  h.update({ messages: huge });
  await h.actions.activateMessageRevision("u2", 1);
  assert.equal(h.state().messages[1].content, huge[1].content);
  const submitted = { messageCountBeforeSend: 3, draft: { text: "second", fileReferences: [] } };
  const stopMessages = huge.slice(0, 4);
  // Agent abort is outside the transcript mutation channel under test.
  api.abort = async () => {};
  const stop = harness({ state: { messages: stopMessages, isRunning: true }, api, runtime: {
    loadFullSessionMessages: async () => stopMessages,
    submittedComposerDrafts: new Map([["s", submitted]]),
  } });
  await stop.actions.abort();
  assert.equal(await submitted.abortResolution, true);
  assert.equal(stop.state().messages[1].content, huge[1].content);
  await api.editAssistantReply({ sessionId: "s", messageId: "a2", expectedContent: "a2", content: "corrected" });
  assert.equal(wire.length, 4);
  assert.ok(wire.every((frame) => Buffer.byteLength(frame) < 256));
});

test("a completed smart stop updates its own cache and restores its session draft after a session switch", async () => {
  const messages = previous.slice(0, 4);
  const submitted = { messageCountBeforeSend: 3, draft: { text: "second", fileReferences: [] } };
  const cached = new Map([["s", messages]]);
  let h;
  h = harness({ state: { messages, isRunning: true }, runtime: {
    loadFullSessionMessages: async () => messages,
    submittedComposerDrafts: new Map([["s", submitted]]), sessionTranscriptCache: cached,
    cacheSessionTranscript: (id, rows) => cached.set(id, rows),
  }, api: { retractPendingSessionPrompt: async () => {
    h.update({ activeSessionId: "other", messages: [row("other-user", "user")] });
    return { retracted: true, removedCount: 1 };
  } } });
  await h.actions.abort();
  assert.deepEqual(cached.get("s").map((message) => message.id), ["u1", "t1", "a1"]);
  assert.equal(h.state().messages.at(-1).id, "other-user");
  assert.equal(h.state().composerPrefill?.sessionId, "s");
  assert.equal(h.state().composerPrefill?.text, "second");
});

function deferred() {
  let resolve;
  const promise = new Promise((res) => { resolve = res; });
  return { promise, resolve };
}

for (const firstFails of [false, true]) {
  test(`consecutive deletes serialize their reads and release the session queue after ${firstFails ? "failure" : "success"}`, async () => {
    const firstStarted = deferred();
    const firstResponse = deferred();
    let durable = [...previous];
    let loads = 0;
    const calls = [];
    let h;
    h = harness({ runtime: { loadFullSessionMessages: async () => { loads++; return [...durable]; } }, api: {
      deleteSessionMessage: async (input) => {
        calls.push(input);
        if (input.messageId === "u1") {
          firstStarted.resolve();
          await firstResponse.promise;
          if (firstFails) throw new Error("first delete failed");
          durable = durable.filter((message) => ["u2", "a2", "u3", "late"].includes(message.id));
        } else {
          durable = durable.filter((message) => !["u2", "a2"].includes(message.id));
        }
        return { ok: true, deleted: true };
      },
    } });
    const first = h.actions.deleteMessage("u1");
    await firstStarted.promise;
    const second = h.actions.deleteMessage("u2");
    // A callback from the surviving turn arrives while the first request waits.
    const late = [row("u3", "user"), row("late", "assistant")];
    durable = [...durable, ...late];
    h.update({ messages: [...h.state().messages, ...late] });
    assert.equal(loads, 1, "the second delete cannot reload pre-mutation durable history");
    firstResponse.resolve();
    await Promise.all([first, second]);
    assert.deepEqual(calls, [{ sessionId: "s", messageId: "u1" }, { sessionId: "s", messageId: "u2" }]);
    assert.deepEqual(h.state().messages.map((message) => message.id), firstFails ? ["u1", "t1", "a1", "u3", "late"] : ["u3", "late"]);
    assert.deepEqual(h.state().messages, durable);
  });
}

test("a queued delete cannot switch to a different active session and releases its queue", async () => {
  const firstStarted = deferred();
  const firstResponse = deferred();
  let durable = [...previous];
  const calls = [];
  let h;
  h = harness({ runtime: { loadFullSessionMessages: async () => [...durable] }, api: {
    deleteSessionMessage: async (input) => {
      calls.push(input);
      if (input.messageId === "u1") { firstStarted.resolve(); await firstResponse.promise; }
      durable = durable.filter((message) => input.messageId === "u1" ? ["u2", "a2"].includes(message.id) : !["u2", "a2"].includes(message.id));
      return { ok: true, deleted: true };
    },
  } });
  const first = h.actions.deleteMessage("u1");
  await firstStarted.promise;
  const queued = h.actions.deleteMessage("u2");
  h.update({ activeSessionId: "other", messages: [row("other", "user")] });
  firstResponse.resolve();
  await Promise.all([first, queued]);
  assert.deepEqual(calls, [{ sessionId: "s", messageId: "u1" }]);
  assert.equal(h.state().messages[0].id, "other");
  h.update({ activeSessionId: "s", messages: [...durable] });
  await h.actions.deleteMessage("u2");
  assert.deepEqual(calls.at(-1), { sessionId: "s", messageId: "u2" });
  assert.deepEqual(h.state().messages, []);
});

test("a missing durable delete target preserves its user-turn projection and cache", async () => {
  const durable = previous.filter((message) => message.id !== "u1");
  const cached = new Map();
  const h = harness({ runtime: {
    loadFullSessionMessages: async () => durable,
    sessionTranscriptCache: cached,
    cacheSessionTranscript: (id, messages) => cached.set(id, messages),
  }, api: { deleteSessionMessage: async () => ({ ok: true, deleted: false, deletedCount: 0 }) } });
  await h.actions.deleteMessage("u1");
  assert.deepEqual(h.state().messages, previous, "a Host no-op cannot hide durable replies after a live-only prompt");
  assert.deepEqual(cached.get("s"), previous);
  assert.equal(h.state().error, null, "a missing target is an acknowledged no-op, not an RPC failure");
});

for (const outcome of ["no-op", "failure"]) {
  for (const switchSession of [false, true]) {
    test(`${outcome} delete preserves its own projection with a new turn, late terminal update, and ${switchSession ? "session switch" : "active session"}`, async () => {
      const started = deferred();
      const response = deferred();
      const cached = new Map();
      const initial = previous.map((message) => message.id === "a2"
        ? { ...message, content: "partial reply", status: "streaming" } : message);
      const h = harness({ state: { messages: initial }, runtime: {
        loadFullSessionMessages: async () => initial,
        sessionTranscriptCache: cached,
        cacheSessionTranscript: (id, messages) => cached.set(id, messages),
      }, api: { deleteSessionMessage: async () => {
        started.resolve();
        await response.promise;
        if (outcome === "failure") throw new Error("delete failed");
        return { ok: true, deleted: false, deletedCount: 0 };
      } } });
      const deleting = h.actions.deleteMessage("u1");
      await started.promise;
      const completed = { ...row("a2", "assistant"), content: "late completed reply" };
      const live = [...h.state().messages.map((message) => message.id === "a2" ? completed : message),
        row("u3", "user"), { ...row("a3", "assistant"), status: "streaming" }];
      const other = [row("other", "user")];
      cached.set("s", live);
      h.update({ activeSessionId: switchSession ? "other" : "s", messages: switchSession ? other : live,
        isRunning: true, runningSessions: { s: true, ...(switchSession ? { other: true } : {}) } });
      response.resolve();
      await deleting;
      const restored = [...previous.slice(0, 3), row("u2", "user"), completed,
        row("u3", "user"), { ...row("a3", "assistant"), status: "streaming" }];
      assert.deepEqual(cached.get("s"), restored);
      assert.deepEqual(h.state().messages, switchSession ? other : restored);
      assert.equal(h.state().isRunning, true);
      assert.equal(h.state().runningSessions.s, true);
      assert.equal(h.state().error, outcome === "failure" ? "delete failed" : null);
    });
  }
}

for (const outcome of ["no-op", "failure"]) {
  for (const switchSession of [false, true]) {
    test(`${outcome} delete preserves a native terminal re-key across ${switchSession ? "session switch" : "active session"}`, async () => {
      const started = deferred();
      const response = deferred();
      const provisional = { ...row("provisional", "assistant"), content: "partial", status: "streaming" };
      const initial = [...previous, provisional];
      const cached = new Map();
      const h = harness({ state: { messages: initial }, runtime: {
        loadFullSessionMessages: async () => initial,
        sessionTranscriptCache: cached,
        cacheSessionTranscript: (id, messages) => cached.set(id, messages),
      }, api: { deleteSessionMessage: async () => {
        started.resolve();
        await response.promise;
        if (outcome === "failure") throw new Error("delete failed");
        return { ok: true, deleted: false, deletedCount: 0 };
      } } });
      const deleting = h.actions.deleteMessage("provisional");
      await started.promise;
      const completed = { ...row("durable-sdk", "assistant"), content: "canonical completion" };
      const event = { type: "message_end", replacesMessageId: "provisional", message: completed };
      const live = [...transcript.projectMessageEnd(h.state().messages, event), row("u3", "user")];
      cached.set("s", live);
      const other = [row("other", "user")];
      h.update({ activeSessionId: switchSession ? "other" : "s", messages: switchSession ? other : live });
      response.resolve();
      await deleting;
      const expected = [...previous, completed, row("u3", "user")];
      assert.deepEqual(cached.get("s"), expected);
      assert.deepEqual(h.state().messages, switchSession ? other : expected);
      assert.equal(h.state().error, outcome === "failure" ? "delete failed" : null);
    });
  }
}

for (const { switchSession, evictCache } of [
  { switchSession: false, evictCache: false },
  { switchSession: true, evictCache: false },
  { switchSession: true, evictCache: true },
]) {
  test(`acknowledged user-turn delete preserves a newer native completion after ${switchSession ? "session switch" : "active session"}${evictCache ? " with evicted cache" : ""}`, async () => {
    const started = deferred();
    const response = deferred();
    const initial = [...previous, { ...row("provisional", "assistant"), status: "streaming" }];
    const cached = new Map();
    const h = harness({ state: { messages: initial, retainedTranscripts: { s: initial, other: [row("other", "user")] } }, runtime: {
      loadFullSessionMessages: async () => initial,
      sessionTranscriptCache: cached,
      cacheSessionTranscript: (id, messages) => cached.set(id, messages),
    }, api: { deleteSessionMessage: async () => {
      started.resolve(); await response.promise;
      return { ok: true, deleted: true, deletedCount: 3 };
    } } });
    const deleting = h.actions.deleteMessage("u2");
    await started.promise;
    assert.deepEqual(h.state().messages, initial, "visible history changes only after Host acknowledgment");
    const completed = row("durable-sdk", "assistant");
    const live = [...transcript.projectMessageEnd(h.state().messages, {
      type: "message_end", replacesMessageId: "provisional", message: completed,
    }), row("u3", "user"), row("a3", "assistant")];
    const other = [row("other", "user")];
    cached.set("s", live);
    h.update({ activeSessionId: switchSession ? "other" : "s", messages: switchSession ? other : live, retainedTranscripts: { s: live, other } });
    if (evictCache) cached.delete("s");
    response.resolve(); await deleting;
    const expected = [...previous.slice(0, 3), row("u3", "user"), row("a3", "assistant")];
    assert.deepEqual(cached.get("s"), expected);
    assert.deepEqual(h.state().retainedTranscripts.s, expected, "retained panes must publish the same acknowledged deletion");
    assert.deepEqual(h.state().retainedTranscripts.other, other);
    assert.deepEqual(h.state().messages, switchSession ? other : expected);
  });
}
