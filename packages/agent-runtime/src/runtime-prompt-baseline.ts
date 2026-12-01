import {
  GEN_UI_SKILL_ID,
  isPromptBaseline,
  PROMPT_BASELINE_SECTIONS,
  promptBaselineText,
  type CommandShellOption,
  type PromptBaseline,
  type PromptBaselineSectionId,
  type SessionPersona,
} from "@pi-desktop/shared";
import { personaSystemPrompt } from "./persona-prompt.js";

export function readPromptBaseline(value: unknown): PromptBaseline | undefined {
  if (value === undefined) return undefined;
  if (!isPromptBaseline(value)) {
    throw Object.assign(new Error("Invalid prompt baseline settings"), { rpcCode: -32602, errorCode: "INVALID_PARAMS" });
  }
  return structuredClone(value);
}

/** Config comparison is order-independent and future IDs cannot change the active prompt. */
export function samePromptBaseline(current?: PromptBaseline, next?: PromptBaseline): boolean {
  if (current?.replacement !== next?.replacement) return false;
  if (current?.replacement !== undefined) return true;
  return PROMPT_BASELINE_SECTIONS.every(({ id }) => current?.overrides[id] === next?.overrides[id]);
}

export function shellScratchVariable(shell: CommandShellOption): string {
  return { powershell: "$env:PI_SCRATCH_DIR", cmd: "%PI_SCRATCH_DIR%", posix: "$PI_SCRATCH_DIR" }[shell.dialect];
}

export function shellSyntaxGuidance(shell: CommandShellOption, baseline?: PromptBaseline): string {
  return promptBaselineText(baseline, `shell-${shell.dialect}`);
}

export function formatScratchDirForShell(shell: CommandShellOption, scratchDir?: string): string | undefined {
  if (!scratchDir) return undefined;
  // POSIX shells (including Git Bash on Windows) require forward slashes.
  return shell.dialect === "posix" ? scratchDir.replaceAll("\\", "/") : scratchDir;
}

export function commandShellGuidance(shell: CommandShellOption, scratchDir?: string, baseline?: PromptBaseline): string {
  const scratchPath = formatScratchDirForShell(shell, scratchDir);
  const scratchVariable = shellScratchVariable(shell);
  return promptBaselineText(baseline, "shell", {
    shellLabel: shell.label,
    shellId: shell.id,
    shellSyntax: shellSyntaxGuidance(shell, baseline),
    shellScratch: scratchPath
      ? promptBaselineText(baseline, "shell-scratch-path", { scratchPath, scratchVariable })
      : promptBaselineText(baseline, "shell-scratch-available", { scratchVariable }),
    scratchVariable,
    ...(scratchPath ? { scratchPath } : {}),
  });
}

export function isolatedWorkspaceGuidance(): string {
  return promptBaselineText(undefined, "isolated-workspace");
}

export function scratchDirectoryPrompt(shell: CommandShellOption, dir?: string, baseline?: PromptBaseline): string {
  const scratchPath = formatScratchDirForShell(shell, dir);
  return scratchPath ? promptBaselineText(baseline, "scratch-directory", { scratchPath, scratchVariable: shellScratchVariable(shell) }) : "";
}

export function composeRuntimeBaseline(opts: {
  baseline?: PromptBaseline;
  persona?: SessionPersona;
  externalOpening?: string;
  commandShell: CommandShellOption;
  hasSubagents: boolean;
  hasScratch: boolean;
  visualizationsDir?: string;
  isolated: boolean;
}): string {
  const { baseline, persona, externalOpening, commandShell, hasSubagents, hasScratch, visualizationsDir, isolated } = opts;
  // Explicit identity selection continues to choose a single opening; replacing
  // the built-ins does not replace that opening or other external sources.
  const opening = personaSystemPrompt(persona, baseline) ?? externalOpening?.trim();
  if (baseline?.replacement !== undefined) return [opening, baseline.replacement.trim()].filter(Boolean).join("\n\n");

  const activeBase: Record<Extract<(typeof PROMPT_BASELINE_SECTIONS)[number], { placement: "base" }>["id"], () => string | undefined> = {
    identity: () => persona ? undefined : opening ?? promptBaselineText(baseline, "identity"),
    "persona-precedence": () => persona ? opening : undefined,
    workflow: () => promptBaselineText(baseline, "workflow"),
    visibility: () => promptBaselineText(baseline, "visibility"),
    "file-references": () => promptBaselineText(baseline, "file-references"),
    delegation: () => hasSubagents ? promptBaselineText(baseline, "delegation") : undefined,
    "delegation-models": () => hasSubagents ? promptBaselineText(baseline, "delegation-models") : undefined,
    editing: () => promptBaselineText(baseline, "editing"),
    shell: () => commandShellGuidance(commandShell, undefined, baseline),
    "scratch-workflow": () => hasScratch ? promptBaselineText(baseline, "scratch-workflow", { scratchVariable: shellScratchVariable(commandShell) }) : undefined,
    "visualization-directory": () => visualizationsDir ? promptBaselineText(baseline, "visualization-directory", { path: visualizationsDir, skillId: GEN_UI_SKILL_ID }) : undefined,
    "isolated-workspace": () => isolated ? promptBaselineText(baseline, "isolated-workspace") : undefined,
  };
  return PROMPT_BASELINE_SECTIONS.flatMap(section => {
    if (section.placement !== "base") return [];
    const text = activeBase[section.id]();
    return text ? [text] : [];
  }).join("\n\n");
}

export function contextBudgetPrompt(baseline: PromptBaseline | undefined, id: Extract<PromptBaselineSectionId, "context-budget" | "context-budget-fallback">, remaining: number): string {
  return promptBaselineText(baseline, id, { remainingTokens: remaining.toLocaleString("en-US") });
}