import { describe, expect, it } from "vitest";
import { CALL_TRACE_LIMITS, isCallTraceSettingsPatch, resolveCallTraceSettings } from "./call-trace.js";

describe("call trace settings", () => {
  it("enables bounded capture but opts out of raw events and referenced inspection on upgrade", () => {
    expect(resolveCallTraceSettings(undefined)).toEqual({ enabled: true, rawNextTurn: false, allowReferencedInspection: false, maxEntryKiB: 256, quotaMiB: 128 });
    expect(resolveCallTraceSettings({ enabled: false })).toMatchObject({ enabled: false, allowReferencedInspection: false });
    expect(resolveCallTraceSettings({ allowReferencedInspection: true }).allowReferencedInspection).toBe(true);
  });
  it("validates partial writes without accepting unknown fields or coerced limits", () => {
    for (const [field, { min, max }] of Object.entries(CALL_TRACE_LIMITS)) {
      for (const n of [min, max]) expect(isCallTraceSettingsPatch({ [field]: n })).toBe(true);
      for (const n of [min - 1, max + 1, 1.5, String(min)]) expect(isCallTraceSettingsPatch({ [field]: n })).toBe(false);
    }
    for (const value of [true, false]) expect(isCallTraceSettingsPatch({ allowReferencedInspection: value })).toBe(true);
    for (const input of [null, [], 42, { other: true }, { rawNextTurn: 1 }, { enabled: "true" },
      { allowReferencedInspection: "true" }, { allowReferencedInspection: null }, { allowReferencedInspection: 1 }]) {
      expect(isCallTraceSettingsPatch(input)).toBe(false);
    }
  });
});
