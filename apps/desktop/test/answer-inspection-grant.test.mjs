import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createInspectionAdmission, createAnswerInspectionGrant } = await import("../electron/main/answer-inspection-grant.ts");

test("inspection origin is single-use main-frame object identity, not caller JSON", () => {
  const admission = createInspectionAdmission(), frame = { url: "app://main" };
  const main = { mainFrame: frame, getURL: () => frame.url };
  const req = { referencedAnswerInspection: true };
  const open = r => admission.open(r, {}, "dest", "current", () => true);
  for (const event of [{ sender: {}, senderFrame: frame }, { sender: main, senderFrame: { ...frame } }, { sender: main, senderFrame: null }]) {
    admission.observe(event, main, req); assert.equal(open(req), undefined);
  }
  admission.observe({ sender: main, senderFrame: frame }, main, req);
  assert.equal(open({ ...req }), undefined); assert.ok(open(req)); assert.equal(open(req), undefined);
});

test("guesses and older owner IDs cannot read; concurrent calls share a turn budget", async () => {
  let calls = 0, live = true;
  const host = { async call(method) { calls++; assert.equal(method, "settings.get"); return { callTrace: { allowReferencedInspection: false } }; } };
  const grant = createAnswerInspectionGrant(host, "dest", "now", () => live);
  const handle = grant.registerAnswer({ sessionId: "source", messageId: "msg", turnId: "previous" });
  const input = { sessionId: "dest", turnId: "now", view: "answer", handle };
  for (const patch of [{ sessionId: "other" }, { turnId: "old" }, { handle: "msg" }, { view: "all" }, { offset: -1 }]) {
    assert.equal((await grant.read({ ...input, ...patch })).available, false);
  }
  assert.equal(calls, 0);
  const results = await Promise.all(Array.from({ length: 13 }, () => grant.read(input)));
  assert.equal(calls, 12); assert.match(results[12].reason, /budget/i);
  live = false; assert.match((await grant.read(input)).reason, /unavailable/i); assert.equal(calls, 12);
});
