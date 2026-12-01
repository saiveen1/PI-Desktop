/**
 * Mode instructions in the system prompt (ADR mode-definitions).
 *
 * A simple mode contributes its definition prompt. A run turn of a staged
 * mode adds the stage prompt (variables substituted), a generated brief of
 * the run and the stage's exit checks, and the inject sections the turn
 * earned: `on.enter` on the first turn of a stage, `on.compaction` after the
 * context was compacted. Everything here is pure; the runtime reads artifact
 * files and hands the reader in.
 */
import {
  modeStage,
  promptBaselineText,
  substituteModeVariables,
  type Mode,
  type ModeDefinition,
  type ModeGate,
  type ModeInject,
  type ModePermission,
  type ModeStage,
  type ModeTurnContext,
  type ModeVariables,
  type PromptBaseline,
  type PromptBaselineSectionId,
} from "@pi-desktop/shared";
import { builtinModePromptId, modeSystemPrompt } from "../mode-prompts.js";
import { COMPLETE_STAGE_TOOL_NAME } from "./complete-stage-tool.js";

/** Ceiling for one injected artifact. */
export const MODE_INJECT_MAX_BYTES = 32 * 1024;
/** Ceiling for the run input quoted in the brief. */
export const MODE_RUN_INPUT_MAX_BYTES = 16 * 1024;

export type ModeArtifactRead =
  | { status: "ok"; text: string }
  | { status: "missing" }
  | { status: "unavailable" };

export type ModeArtifactReader = (path: string) => Promise<ModeArtifactRead>;

export type ModeInjectSections = { enter: readonly string[]; compaction: readonly string[] };

export type ModePromptState = {
  modeId: Mode;
  /** The definition of `modeId`, or undefined for builtin fallbacks. */
  definition?: ModeDefinition;
  modeTurn?: ModeTurnContext;
  level: ModePermission;
  injects?: ModeInjectSections;
};

/** Cut `text` to at most `maxBytes` UTF-8 bytes, marking the cut. */
export function capUtf8(text: string, maxBytes: number, marker: string): string {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= maxBytes) return text;
  const cut = new TextDecoder().decode(bytes.subarray(0, maxBytes)).replace(/\uFFFD+$/, "");
  return `${cut}\n${marker}`;
}

/**
 * The host Read tool returns a `[path#TAG]` header and `N:` line prefixes;
 * an inject wants the document itself.
 */
export function artifactTextFromRead(content: string): string {
  const lines = content.split("\n");
  if (lines.length && /^\[[^\n]*#[^\]#\n]+\]$/.test(lines[0])) lines.shift();
  if (!lines.every((line) => line === "" || /^\d+:/.test(line))) return content;
  return lines.map((line) => line.replace(/^\d+:/, "")).join("\n").replace(/\n+$/, "");
}

export function modeTurnVariables(turn: ModeTurnContext): ModeVariables {
  return { runId: turn.runId, runInput: turn.input, artifactPaths: turn.artifactPaths };
}

function artifactPath(definition: ModeDefinition, turn: ModeTurnContext, id: string): string {
  const declared = definition.artifacts.find((artifact) => artifact.id === id);
  return turn.artifactPaths[id] ?? substituteModeVariables(declared?.path ?? id, { runId: turn.runId });
}

function escapeTag(text: string, tag: string): string {
  return text.split(`</${tag}`).join(`<\\/${tag}`);
}

/** Resolve one event's injects; each entry becomes one prompt block. */
export async function resolveModeInjects(
  injects: readonly ModeInject[],
  definition: ModeDefinition,
  turn: ModeTurnContext,
  readArtifact: ModeArtifactReader,
): Promise<string[]> {
  const blocks: string[] = [];
  for (const inject of injects) {
    if (inject.kind === "text") {
      blocks.push(substituteModeVariables(inject.text, modeTurnVariables(turn)));
      continue;
    }
    const path = artifactPath(definition, turn, inject.artifact);
    const read = await readArtifact(path);
    if (read.status === "missing") {
      blocks.push(`Artifact \`${inject.artifact}\` (\`${path}\`) does not exist yet.`);
    } else if (read.status === "unavailable") {
      blocks.push(`Artifact \`${inject.artifact}\` (\`${path}\`) could not be read.`);
    } else {
      const text = capUtf8(read.text, MODE_INJECT_MAX_BYTES, `[truncated: the artifact exceeds ${MODE_INJECT_MAX_BYTES / 1024} KiB; Read the file for the rest]`);
      blocks.push(`Current content of artifact \`${inject.artifact}\` (\`${path}\`):\n<mode-artifact id="${inject.artifact}">\n${escapeTag(text, "mode-artifact")}\n</mode-artifact>`);
    }
  }
  return blocks;
}

function gateLine(definition: ModeDefinition, turn: ModeTurnContext, gate: ModeGate, index: number): string {
  const number = `${index + 1}.`;
  if (gate.kind === "ask") return `${number} The user must approve the stage.`;
  const onFail = gate.onFail.goto
    ? ` A failure moves the run to stage \`${gate.onFail.goto}\`; after ${gate.onFail.retries + 1} failures the stage is blocked.`
    : ` After ${gate.onFail.retries + 1} failures the stage is blocked until the user intervenes.`;
  if (gate.kind === "require") {
    const artifact = definition.artifacts.find((entry) => entry.id === gate.artifact);
    const headings = artifact?.requiredHeadings.length ? ` with the headings ${artifact.requiredHeadings.map((heading) => `"${heading}"`).join(", ")}` : "";
    return `${number} Artifact \`${gate.artifact}\` (\`${artifactPath(definition, turn, gate.artifact)}\`) must exist${headings}.${onFail}`;
  }
  const command = substituteModeVariables(gate.command, { runId: turn.runId, artifactPaths: turn.artifactPaths });
  return `${number} The host runs \`${command}\` (timeout ${gate.timeoutMinutes} min); it must exit with code 0.${onFail}`;
}

function originLine(turn: ModeTurnContext): string {
  switch (turn.origin) {
    case "host":
      return "The host started this turn to continue the run; no new user message arrived.";
    case "approval":
      return "The user approved the previous stage; this turn continues the run.";
    default:
      return "The user's message started or continued this turn.";
  }
}

function flowLine(stage: ModeStage): string {
  if (stage.loop) {
    return "This stage repeats: after each normal turn the host starts another turn until its exit checks pass, a blocked report or execution error stops continuation, or the run's budget runs out.";
  }
  if (stage.exit.length === 0) {
    return `This stage has no exit checks: it completes when this turn ends, or as soon as you call ${COMPLETE_STAGE_TOOL_NAME}.`;
  }
  return "If this turn ends before the stage completes, the run waits for the user.";
}

/** Generated description of the run, the stage and how it completes. */
export function stageBrief(definition: ModeDefinition, stage: ModeStage, turn: ModeTurnContext, baseline?: PromptBaseline): string {
  const index = definition.stages.findIndex((entry) => entry.id === stage.id);
  const input = capUtf8(turn.input, MODE_RUN_INPUT_MAX_BYTES, "[truncated]");
  const template = (id: PromptBaselineSectionId, values?: Record<string, string>) =>
    promptBaselineText(baseline, id, { completeStageTool: COMPLETE_STAGE_TOOL_NAME, ...values });
  const header = template("mode-run-header", {
    runId: turn.runId, modeLabel: definition.label, modeId: definition.id, stageId: stage.id,
    stageIndex: String(index + 1), stageCount: String(definition.stages.length),
    stageEntry: turn.enteredStage ? "The run entered this stage with this turn." : "The stage started in an earlier turn; continue its work.",
    turnOrigin: originLine(turn),
    stagePermission: stage.permission === "agent"
      ? "Stage permission: agent. The full tool set is available under the session's permission policy."
      : `Stage permission: contract (read-only). Write artifacts only through ${COMPLETE_STAGE_TOOL_NAME}.`,
    stageFlow: flowLine(stage),
  });
  const inputBlock = [template("mode-run-input-header"), `<run-input>\n${escapeTag(input, "run-input")}\n</run-input>`]
    .filter(Boolean).join("\n");
  const artifacts = definition.artifacts.length ? [
    template("mode-run-artifacts-header"),
    ...definition.artifacts.map((artifact) => {
      const headings = artifact.requiredHeadings.length ? `; required headings: ${artifact.requiredHeadings.join(", ")}` : "";
      return `- \`${artifact.id}\`: \`${artifactPath(definition, turn, artifact.id)}\`${headings}`;
    }),
  ].filter(Boolean).join("\n") : "";
  const exit = [
    ...(stage.exit.length ? [template("mode-run-exit-header"), ...stage.exit.map((gate, gateIndex) => gateLine(definition, turn, gate, gateIndex))]
      : [template("mode-run-no-exit")]),
    stage.next ? template("mode-run-next-stage", { nextStage: stage.next })
      : template("mode-run-return-mode", { returnMode: definition.returnTo }),
  ].filter(Boolean).join("\n");
  return [header, inputBlock, artifacts, exit, template("mode-run-report")].filter(Boolean).join("\n\n");
}

/**
 * The mode part of the system prompt. Builtin Agent and Plan produce exactly
 * their historical text, with or without a definition.
 */
export function composeModeInstructions(state: ModePromptState, baseline?: PromptBaseline): string {
  const { modeId, definition, modeTurn, level } = state;
  if (!definition) return modeSystemPrompt(modeId, baseline);
  const stage = modeTurn ? modeStage(definition, modeTurn.stageId) : undefined;
  const vars = modeTurn ? modeTurnVariables(modeTurn) : {};
  const builtin = definition.source === "builtin" ? builtinModePromptId(modeId) : undefined;
  const body = builtin ? builtinSnapshotText(baseline, builtin, definition.prompt, modeId) : definition.prompt;
  const parts = [modeTurn ? substituteModeVariables(body, vars) : body];
  if (level === "contract" && modeId !== "plan") parts.push(promptBaselineText(baseline, "mode-contract", { modeId }));
  if (modeTurn && stage) {
    const stagePrompt = builtin === "mode-goal" && stage.id === "work"
      ? builtinSnapshotText(baseline, "mode-goal-work", stage.prompt, modeId) : stage.prompt;
    if (stagePrompt) {
      parts.push([promptBaselineText(baseline, "mode-stage-header"), substituteModeVariables(stagePrompt, vars)].filter(Boolean).join("\n"));
    }
    parts.push(stageBrief(definition, stage, modeTurn, baseline));
    const injects = state.injects ?? { enter: [], compaction: [] };
    if (injects.enter.length) parts.push(withInjectHeader(promptBaselineText(baseline, "mode-on-enter"), injects.enter));
    if (injects.compaction.length) parts.push(withInjectHeader(promptBaselineText(baseline, "mode-on-compaction"), injects.compaction));
  }
  return parts.filter(Boolean).join("\n\n");
}

/** Keep unedited historical mode snapshots pinned to their original prompt bytes. */
function builtinSnapshotText(baseline: PromptBaseline | undefined, id: PromptBaselineSectionId, snapshot: string, modeId: Mode): string {
  return baseline && (baseline.replacement !== undefined || Object.hasOwn(baseline.overrides, id))
    ? promptBaselineText(baseline, id, { modeId }) : snapshot;
}

function withInjectHeader(header: string, content: readonly string[]): string {
  return (header ? [header, ...content] : content).join("\n\n");
}
