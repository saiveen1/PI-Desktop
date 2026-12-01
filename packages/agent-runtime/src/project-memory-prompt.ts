import { promptBaselineText, type PromptBaseline } from "@pi-desktop/shared";

/**
 * Project memory is durable user context, not a second instruction layer.
 * Keep the boundary explicit so it can inform a task without overriding the
 * runtime's safety, tool, or collaboration rules.
 */
export function projectMemoryPrompt(content?: string, baseline?: PromptBaseline): string | undefined {
  const memory = content?.trim();
  if (!memory) return undefined;
  return [promptBaselineText(baseline, "project-memory-header"), memory].filter(Boolean).join("\n\n");
}
