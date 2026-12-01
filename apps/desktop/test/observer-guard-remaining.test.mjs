import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { observerGuardRemaining } = await import("../src/lib/observer-guard-remaining.ts");

test("only an owned live snapshot exposes an integer remainder, including zero", () => {
  const status = { sessionId: "a", isRunning: true, currentTurnId: "turn", runDiagnostics: { turnId: "turn" }, observerRemaining: 3 };
  assert.equal(observerGuardRemaining("a", status), 3);
  assert.equal(observerGuardRemaining("a", { ...status, observerRemaining: 0 }), 0);
  assert.equal(observerGuardRemaining("b", status), undefined);
  for (const patch of [{ isRunning: false }, { currentTurnId: "other" }, { observerRemaining: undefined }, { observerRemaining: -1 }, { observerRemaining: 101 }, { observerRemaining: 0.5 }]) {
    assert.equal(observerGuardRemaining("a", { ...status, ...patch }), undefined);
  }
});
