import { promptBaselineText, type PromptBaseline } from "@pi-desktop/shared";
import type { ProjectInstructions } from "./project-instructions.js";

export function projectInstructionsPrompt(
  instructions?: ProjectInstructions, baseline?: PromptBaseline,
): string | undefined {
  if (!instructions?.entries.length) return undefined;
  return [
    promptBaselineText(baseline, "project-instructions-header"),
    ...instructions.entries.map(entry => `## ${entry.source}\n\n${entry.content}`),
  ].filter(Boolean).join("\n\n").trimEnd();
}
