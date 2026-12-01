import { isRecord } from "./agent-messages.js";

/** Render the same division of work before dispatch and on the child's first request. */
export const PARENT_SHELL_OWNERSHIP = "The parent owns shell preflight and command verification";
export const SCOPED_TASK_GUIDANCE = `Use scope.write to constrain workspace writes. The scoped tools beside each role apply to a nonempty path list; [] also removes Edit and Write. Bash and opaque tools do not cross the boundary. ${PARENT_SHELL_OWNERSHIP}: perform mandatory workspace checks before dispatch (a standalone git status --short can be observed by the runtime; otherwise include the verified preflight facts in the brief), delegate the file work, then run applicable checks against the resulting changes. Do not assign git, builds or test commands to that child, widen its scope, or resume it just to explain this split. A resume keeps its original scope.`;

export function scopedWorkGuidance(editable: boolean): string {
  return `${PARENT_SHELL_OWNERSHIP}. ${editable ? "Implement the in-scope file changes and tests using your available tools." : "Complete the inspection or advice using your available tools; do not write files."} Shell portions of the brief (Git checks, formatting commands, builds, test execution) belong to the parent, not to this worker. Do not stop solely because you cannot run them. Name any remaining checks in your report; do not claim they passed. If a mandatory prerequisite is genuinely unmet, do not bypass it.`;
}

/** Only a previous observation, never a clean-tree certificate or authorization. */
export class ParentGitObservation {
  private last?: { epoch: number; root?: string; at: number; changed: boolean };

  observe(epoch: number, root: string | undefined, args: unknown, result: { ok: boolean; denied?: boolean; isError?: boolean; content: unknown }): void {
    if (!isRecord(args) || args.runInBackground || typeof args.command !== "string" || args.command.trim() !== "git status --short") return;
    this.last = undefined;
    if (!result.ok || result.isError || result.denied || !isRecord(result.content) || result.content.exitCode !== 0 || typeof result.content.stdout !== "string") return;
    this.last = { epoch, root, at: Date.now(), changed: Boolean(result.content.stdout.trim()) };
  }

  describe(epoch: number, root: string | undefined, separateWorktree: boolean): string | undefined {
    if (separateWorktree) return "This child has a separate worktree. A parent Git status is not evidence about this tree.";
    const obs = this.last;
    if (!obs || obs.epoch !== epoch || obs.root !== root) return undefined;
    return `Parent observed git status --short succeed in this workspace at ${new Date(obs.at).toISOString()} (${obs.changed ? "output listed changes" : "no changes listed"}). Do not repeat this historical preflight; inspect current target files and preserve unrelated changes. This is not a test result.`;
  }
}

export function verificationHandoff(scope: readonly string[] | undefined, status: string, observation?: { confirmedWritePaths: readonly string[] }) {
  if (scope === undefined || status === "running") return {};
  const evidence = !observation ? "" : observation.confirmedWritePaths.length ? " The Host confirmed file writes in this run." : " No file write was confirmed in this run.";
  return { parentVerification: `Parent verification handoff:${evidence} Review the result and run applicable shell checks before claiming delivery. The child report is not a verification result.` };
}
