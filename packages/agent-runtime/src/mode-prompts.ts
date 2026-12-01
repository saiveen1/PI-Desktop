import { DEFAULT_RUNTIME_SYSTEM_PROMPT, promptBaselineText, type Mode, type PromptBaseline } from "@pi-desktop/shared";

export { DEFAULT_RUNTIME_SYSTEM_PROMPT } from "@pi-desktop/shared";

export const PLAN_MODE_SYSTEM_PROMPT = promptBaselineText(undefined, "mode-plan");
export const GOAL_MODE_SYSTEM_PROMPT = promptBaselineText(undefined, "mode-goal");
export const GOAL_WORK_STAGE_PROMPT = promptBaselineText(undefined, "mode-goal-work");
export const AGENT_MODE_SYSTEM_PROMPT = promptBaselineText(undefined, "mode-agent");
export const CONTRACT_MODE_POLICY_PROMPT = promptBaselineText(undefined, "mode-contract");

export function composeModeSystemPrompt(
  mode: Mode,
  basePrompt = DEFAULT_RUNTIME_SYSTEM_PROMPT,
  modeInstructions = modeSystemPrompt(mode),
): string {
  return [basePrompt.trim(), modeInstructions].filter(Boolean).join("\n\n");
}

export function builtinModePromptId(mode: Mode): "mode-agent" | "mode-plan" | "mode-goal" | undefined {
  switch (mode) {
    case "agent": return "mode-agent";
    case "plan": return "mode-plan";
    case "goal": return "mode-goal";
    default: return undefined;
  }
}

/** Builtin fallback: legacy Goal and undefined custom modes are read-only. */
export function modeSystemPrompt(mode: Mode, baseline?: PromptBaseline): string {
  const id = builtinModePromptId(mode) ?? "mode-unknown";
  const opening = promptBaselineText(baseline, id, { modeId: mode });
  if (mode === "agent" || mode === "plan") return opening;
  return [opening, promptBaselineText(baseline, "mode-contract", { modeId: mode })].filter(Boolean).join("\n\n");
}