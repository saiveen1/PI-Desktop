import { describe, expect, it } from "vitest";
import { CALL_TRACE_LIMITS, isCallTraceSettingsPatch, resolveCallTraceSettings } from "./call-trace.js";

describe("call trace settings", () => {
  it("enables bounded content capture but not event capture on upgrade", () => {
    expect(resolveCallTraceSettings(undefined)).toEqual({ enabled: true, rawNextTurn: false, maxEntryKiB: 256, quotaMiB: 128 });
    expect(resolveCallTraceSettings({ enabled: false }).enabled).toBe(false);
  });
  it("validates partial writes without accepting unknown fields or coerced limits", () => {
    for (const [field, { min, max }] of Object.entries(CALL_TRACE_LIMITS)) {
      for (const n of [min, max]) expect(isCallTraceSettingsPatch({ [field]: n })).toBe(true);
      for (const n of [min - 1, max + 1, 1.5, String(min)]) expect(isCallTraceSettingsPatch({ [field]: n })).toBe(false);
    }
    for (const input of [null, [], 42, { other: true }, { rawNextTurn: 1 }, { enabled: "true" }]) expect(isCallTraceSettingsPatch(input)).toBe(false);
  });
});
