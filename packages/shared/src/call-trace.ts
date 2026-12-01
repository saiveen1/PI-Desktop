export type CallTraceSettings = {
  enabled: boolean;
  rawNextTurn: boolean;
  allowReferencedInspection: boolean;
  maxEntryKiB: number;
  quotaMiB: number;
};
export const CALL_TRACE_LIMITS = {
  maxEntryKiB: { min: 1, max: 1024 },
  quotaMiB: { min: 1, max: 4096 },
} as const;
export const DEFAULT_CALL_TRACE_SETTINGS: Readonly<CallTraceSettings> = Object.freeze({
  enabled: true, rawNextTurn: false, allowReferencedInspection: false, maxEntryKiB: 256, quotaMiB: 128,
});
export function isCallTraceSettingsPatch(value: unknown): value is Partial<CallTraceSettings> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.entries(value).every(([key, v]) => {
    if (key === "enabled" || key === "rawNextTurn" || key === "allowReferencedInspection") return typeof v === "boolean";
    if (key !== "maxEntryKiB" && key !== "quotaMiB") return false;
    const { min, max } = CALL_TRACE_LIMITS[key];
    return typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max;
  });
}
export function resolveCallTraceSettings(value: unknown): CallTraceSettings {
  return { ...DEFAULT_CALL_TRACE_SETTINGS, ...(isCallTraceSettingsPatch(value) ? value : {}) };
}
export type CallTraceKind = "request" | "response" | "stream" | "raw" | "toolCall" | "toolResult" | "error";
export type CallTraceState = "complete" | "truncated" | "unavailable" | "evicted";
export type CallTraceEntry = {
  id: string; kind: CallTraceKind; attempt: number; at: number; format: "json" | "text"; state: CallTraceState;
};
export type CallTraceTarget = { sessionId: string; turnId: string };
export type CallTraceReadResult = { body: string | null; state: CallTraceState };
