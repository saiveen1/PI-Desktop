import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { inspectReferencedAnswer } = await import("../electron/main/referenced-answer-inspection.ts");

const target = Object.freeze({ sessionId: "source", messageId: "answer", turnId: "turn" });
const dangerous = "Private prompt and tool declarations";
const unavailable = /^Error: Referenced answer inspection is unavailable\.$/u;
function fixture() {
  const row = { id: "answer", role: "assistant", turnId: "turn", content: "Saved answer", thinking: dangerous };
  const f = {
    consent: true, row, sessions: new Map(Object.entries({
      source: { id: "source", projectPath: "/work", messages: [row], messageEnd: 23 },
      destination: { id: "destination", projectPath: "/work", messages: [] },
    })), calls: [], state: "complete", body: JSON.stringify({ source: "adapter-onPayload", wireBodyObserved: false, payload: {
      model: "model-1", messages: [{ content: dangerous }], tools: [{ name: dangerous }], stream: true, temperature: 0,
    } }), entries: [],
    async call(method, params) {
      f.calls.push({ method, params });
      if (method === "settings.get") return { callTrace: { allowReferencedInspection: f.consent } };
      if (method === "session.get") {
        assert.equal(params.messageLimit, 1);
        assert.ok(params.contentLimit > 0 && params.contentLimit <= 8192);
        if (params.messageAround !== undefined) {
          assert.equal(params.id, "source");
          assert.equal(params.messageAround, target.messageId);
        } else assert.equal(params.messageBefore, params.id === "source" ? 23 : 0);
        return { session: f.sessions.get(params.id) ?? null };
      }
      if (method === "session.listCallTrace" || method === "session.readCallTrace") {
        assert.equal(params.sessionId, target.sessionId);
        assert.equal(params.turnId, target.turnId);
        await f.beforeTraceReturn?.();
        if (method === "session.listCallTrace") return { entries: f.entries };
        if (params.id === "known") return { state: f.state, body: f.body };
      }
      // Unknown entries (including ids known only to a sibling turn) never redirect.
      throw new Error(dangerous);
    },
    inspect(query = {}, destination = "destination") { return inspectReferencedAnswer(f, destination, target, query); },
    entry(query = {}) { return f.inspect({ entryId: "known", ...query }); },
  };
  return f;
}

function bounded(result) {
  assert.equal(result.untrusted, true);
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 4096);
  return result;
}

test("default entry exposes captured payload fields and provenance, not the history or declarations", async () => {
  const f = fixture();
  const result = bounded(await f.entry());
  assert.equal(result.view, "entry");
  assert.equal(result.source, "adapter-onPayload");
  assert.equal(result.wireBodyObserved, false);
  assert.ok(!JSON.stringify(result).includes(dangerous));
  assert.deepEqual(result.evidence.payload.fields.map(v => [v.name, v.value ?? v.length]), [
    ["model", "model-1"], ["messages", 1], ["tools", 1], ["stream", true], ["temperature", 0],
  ]);
  const selected = bounded(await f.entry({ pointer: "/payload/messages/0/content" }));
  assert.equal(selected.evidence.text, dangerous);
  assert.equal(selected.source, result.source);
  assert.equal(f.calls.filter(c => c.method === "session.listCallTrace").length, 0);
  await assert.rejects(f.inspect({ view: "entry", entryId: "sibling-only" }), unavailable);
});

test("directory pages bound both count and serialized bytes, never fetch or return a body", async () => {
  const f = fixture();
  assert.deepEqual((await f.inspect()).entries, []);
  f.entries = Array.from({ length: 130 }, (_, i) => ({ id: `${"\u0001".repeat(240)}${i}`, kind: "toolCall", at: i,
    attempt: 1, state: "complete", format: "json", body: dangerous }));
  const seen = [];
  let offset = 0;
  do {
    const page = bounded(await f.inspect({ offset }));
    assert.equal(page.total, 130);
    assert.equal(page.offset, offset);
    assert.ok(page.entries.length > 0 && page.entries.length <= 16);
    assert.ok(!JSON.stringify(page).includes(dangerous));
    seen.push(...page.entries.map(entry => entry.id));
    offset = page.nextOffset;
  } while (offset !== null);
  assert.deepEqual(seen, f.entries.map(entry => entry.id));
  assert.equal(f.calls.filter(c => c.method === "session.readCallTrace").length, 0);
});

test("saved answer is an exact display-text preview, not trace, reasoning, or another assistant row", async () => {
  const f = fixture();
  f.sessions.get("source").messages.unshift({ ...f.row, id: "sibling", content: dangerous });
  f.row.content = "🚀".repeat(10_000);
  const page = bounded(await f.inspect({ view: "answer" }));
  assert.equal(page.source, "transcript-display-preview");
  assert.equal(page.mayBeClipped, true);
  assert.ok(!JSON.stringify(page).includes(dangerous));
  assert.equal(page.evidence.length, 8192 * 2);
  assert.equal(page.evidence.text, f.row.content.slice(0, page.evidence.nextOffset));
  const tail = bounded(await f.inspect({ view: "answer", offset: page.evidence.length - 2 }));
  assert.equal(tail.evidence.text, "🚀");
  assert.equal(tail.evidence.nextOffset, null);
  assert.ok(!f.calls.some(c => c.method.endsWith("CallTrace")));
});

test("missing, deleted, foreign-project, remote/native and nested sources fail before any trace RPC", async () => {
  for (const mutate of [
    f => f.sessions.delete("source"), f => f.sessions.delete("destination"),
    f => { f.sessions.get("source").id = "sibling"; }, f => { f.sessions.get("destination").id = "sibling"; },
    f => { f.sessions.get("source").projectPath = "/work/subproject"; }, f => { f.sessions.get("destination").projectPath = "/wOrK"; },
    f => { f.sessions.get("source").remoteWorkspace = {}; }, f => { f.sessions.get("destination").source = "remote"; },
    f => { f.sessions.get("source").source = "pi-native"; }, f => { f.row.role = "tool"; },
    f => { f.row.id = "sibling"; }, f => { f.row.status = "streaming"; },
    f => { f.row.runDiagnostics = { turnId: target.turnId }; delete f.row.turnId; },
    f => { f.row.turnId = "other-turn"; }, f => { f.row.parentToolCallId = "task"; },
    f => { f.row.nestedParentToolCallId = "nested"; }, f => { f.row.agentName = "delegate"; },
  ]) {
    const f = fixture();
    mutate(f);
    await assert.rejects(f.entry(), unavailable);
    assert.ok(!f.calls.some(c => c.method.endsWith("CallTrace")));
  }
  const f = fixture();
  for (const sessionId of ["remote:host:id", "native-pi:id", "native:id"]) {
    await assert.rejects(inspectReferencedAnswer(f, "destination", { ...target, sessionId }, {}), unavailable);
    await assert.rejects(inspectReferencedAnswer(f, sessionId, target, {}), unavailable);
  }
  assert.equal(f.calls.length, 0);
});

test("projectless inspection is self-only; query cannot redirect a granted source", async () => {
  const f = fixture();
  for (const session of f.sessions.values()) delete session.projectPath;
  await assert.rejects(f.entry(), unavailable);
  const previous = bounded(await f.inspect({ view: "answer" }, "source"));
  assert.equal(previous.evidence.text, "Saved answer");
  for (const field of ["sessionId", "turnId", "messageId"]) {
    await assert.rejects(f.inspect({ [field]: "sibling" }, "source"), /Invalid inspection query/u);
  }
});

test("consent and ownership are live, including revocation or a move during a pending read", async () => {
  for (const state of [false, undefined, "true", 1]) {
    const f = fixture(); f.consent = state;
    await assert.rejects(f.entry(), unavailable);
    assert.deepEqual(f.calls.map(c => c.method), ["settings.get"]);
  }
  for (const invalidate of [f => { f.consent = false; }, f => f.sessions.delete("source"),
    f => { f.sessions.get("destination").projectPath = "/new"; }, f => { f.row.turnId = "other"; }]) {
    const f = fixture();
    f.beforeTraceReturn = () => invalidate(f);
    await assert.rejects(f.entry(), unavailable);
    assert.ok(f.calls.some(c => c.method === "session.readCallTrace"));
  }
});

test("JSON pointer uses escaped own keys only and distinguishes empty, null, missing and capture loss", async () => {
  const f = fixture();
  f.body = '{"a/b":{"~":["",null,{},[]]},"__proto__":{"data":"owned"}}';
  const at = async pointer => bounded(await f.entry({ pointer }));
  assert.equal((await at("/a~1b/~0/0")).evidence.text, "");
  assert.equal((await at("/a~1b/~0/1")).evidence.value, null);
  for (const i of [2, 3]) assert.deepEqual((await at(`/a~1b/~0/${i}`)).evidence.fields, []);
  assert.equal((await at("/__proto__/data")).evidence.text, "owned");
  assert.equal({}.data, undefined);
  for (const pointer of ["/absent", "/constructor", "/toString", "/a~1b/~0/length", "/a~1b/~0/01", "/a~1b/~0/5"]) {
    assert.equal((await at(pointer)).found, false);
  }
  for (const state of ["evicted", "unavailable"]) {
    f.state = state; f.body = null;
    const absent = await at("/missing");
    assert.equal(absent.state, state);
    assert.equal(absent.evidence, null);
    assert.equal(absent.found, undefined);
  }
  f.state = "truncated"; f.body = `{"messages":"${dangerous}`;
  const partial = await at("/messages");
  assert.equal(partial.state, "truncated");
  assert.equal(partial.representation, "unparseable");
  assert.ok(!JSON.stringify(partial).includes(dangerous));
  f.body = '{"source":"http-body","payload":{"truncated":true}}';
  assert.equal((await at("/payload/truncated")).state, "truncated");
});

test("bounded text pages preserve multibyte and escaped content, including exact end", async () => {
  const f = fixture(), text = '😃中\u0000"\\\n'.repeat(2500);
  f.body = JSON.stringify({ text });
  let offset = 0, full = "";
  do {
    const result = bounded(await f.entry({ pointer: "/text", offset }));
    assert.equal(result.evidence.offset, offset);
    assert.ok(result.evidence.text.length > 0);
    full += result.evidence.text;
    offset = result.evidence.nextOffset;
  } while (offset !== null);
  assert.equal(full, text);
  const end = await f.entry({ pointer: "/text", offset: text.length });
  assert.equal(end.evidence.text, "");
  assert.equal(end.evidence.nextOffset, null);
  for (const bad of [1, text.length + 1, -1, 1.5, Infinity, "0"]) {
    await assert.rejects(f.entry({ pointer: "/text", offset: bad }), /Invalid inspection query/u);
  }
});

test("collection pages continue structurally; malformed queries and oversized Host bodies fail without echoing input", async () => {
  const f = fixture();
  f.body = JSON.stringify(Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`long-${i}`, [dangerous]])));
  const page = bounded(await f.entry());
  const more = bounded(await f.entry({ offset: page.evidence.nextOffset }));
  assert.equal(page.evidence.fields.length, page.evidence.nextOffset);
  assert.equal(more.evidence.fields[0].name, `long-${page.evidence.nextOffset}`);
  assert.ok(!JSON.stringify(more).includes(dangerous));
  for (const query of [[], { pointer: "" }, { entryId: "" }, { view: "entry" }, { view: "answer", entryId: "known" },
    { view: "else" }, { entryId: "known", pointer: 1 }, { entryId: "known", pointer: "x" },
    { entryId: "known", pointer: "/~2" }, { entryId: "known", pointer: "/x".repeat(33) }]) {
    await assert.rejects(f.inspect(query), /Invalid inspection query/u);
  }
  f.body = "中".repeat(360000);
  await assert.rejects(f.entry(), unavailable);
  f.body = null;
  await assert.rejects(f.entry(), unavailable);
});

test("empty stored body is distinct from eviction, and plain text is paginated without invented provenance", async () => {
  const f = fixture();
  f.body = "";
  const empty = bounded(await f.entry());
  assert.equal(empty.found, true);
  assert.equal(empty.evidence.text, "");
  assert.equal(empty.source, null);
  assert.equal(empty.state, "complete");
  f.body = "Unstructured trace note. ".repeat(200);
  const page = bounded(await f.entry());
  assert.ok(page.evidence.nextOffset > 0);
  const next = bounded(await f.entry({ offset: page.evidence.nextOffset }));
  assert.equal(page.evidence.text + next.evidence.text, f.body);
  assert.deepEqual(f.calls.filter(c => c.method === "session.get" && c.params.id === "source").slice(0, 2).map(c => c.params), [
    { id: "source", messageLimit: 1, contentLimit: 1, messageAround: "answer" },
    { id: "source", messageLimit: 1, contentLimit: 1, messageBefore: 23 },
  ]);
});
