import type { ToolTokenUsage, UiMessage } from "@pi-desktop/shared";

const MAX_TASKWAIT_RESULT_CHARS = 50_000;

/** Render the handoff separately from the raw report, within the parent context budget. */
export function formatDelegationResults(
  results: Array<{ delegationId: string; agent: string; status: string; report: string; parentVerification?: string }>,
  note?: string,
): { text: string; includedDelegationIds: Set<string> } {
  const parts: string[] = [];
  const includedDelegationIds = new Set<string>();
  let total = 0;
  let omitted = 0;
  for (const result of results) {
    const resumeHint = result.status === "failed"
      ? `\nIf this delegation did not finish the work, retry it with Task(resume: "${result.delegationId}"). If resume is rejected because no history is available, start a new delegation.`
      : "";
    const block = [`## ${result.agent} (${result.delegationId}) — ${result.status}`, ...(result.parentVerification ? [result.parentVerification] : []), `${result.report}${resumeHint}`].join("\n");
    if (total + block.length > MAX_TASKWAIT_RESULT_CHARS) {
      omitted++;
      continue;
    }
    parts.push(block);
    includedDelegationIds.add(result.delegationId);
    total += block.length + 2;
  }
  if (omitted) parts.push(`[${omitted} more result${omitted === 1 ? "" : "s"} omitted to protect this context; call TaskWait with their delegationIds to re-read one.]`);
  return { text: [note, ...parts].filter(part => part?.trim()).join("\n\n"), includedDelegationIds };
}

/** Refresh the original Task row without repeating the tool or its token usage. */
export function settledDelegationMessage(
  message: UiMessage,
  summary: Record<string, unknown>,
): UiMessage {
  const result = {
    content: [
      { type: "text", text: `Delegation ${summary.delegationId}: ${summary.status}.` },
    ],
    details: summary,
  };
  return { ...message, content: JSON.stringify(result), toolResult: result };
}

/** Retain the original, already completed Task call when its delegate starts. */
export function taskMessageSnapshot({
  toolCallId,
  toolName,
  args,
  startedAt,
  endedAt,
  result,
  toolUsage,
}: {
  toolCallId: string;
  toolName: string;
  args: unknown;
  startedAt: number;
  endedAt: number;
  result: unknown;
  toolUsage?: ToolTokenUsage;
}): UiMessage {
  return {
    id: toolCallId,
    role: "tool",
    content: JSON.stringify(result),
    createdAt: new Date(startedAt).toISOString(),
    toolCallId,
    toolName,
    toolArgs: args,
    toolStatus: "success",
    toolResult: result,
    toolCompletedAt: new Date(endedAt).toISOString(),
    toolDurationMs: Math.max(0, endedAt - startedAt),
    ...(toolUsage ? { toolUsage } : {}),
    status: "complete",
    isError: false,
  };
}
