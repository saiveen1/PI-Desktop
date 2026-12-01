import type { QueuedPrompt } from "../../lib/queued-prompts";
import { sessionAllows } from "../../lib/remote-session-safety";
import type { StoreAccess } from "../slices/types";

type Phase = NonNullable<QueuedPrompt["compaction"]>["phase"];

/** Local rows share the visible queue, but cannot enter Host admission until
 * the checkpoint releases. Never consult the active editor or overwrite it. */
export function createCompactionQueue({ get, set }: StoreAccess, push: (row: QueuedPrompt, startGoal: boolean, selection: number) => Promise<boolean>) {
  const draining = new Set<string>();

  function transition(sessionId: string, select: (row: QueuedPrompt) => boolean, phase: Phase) {
    const rows = get().queuedPrompts[sessionId];
    if (!rows?.some(select)) return;
    set({ queuedPrompts: { ...get().queuedPrompts, [sessionId]: rows.map(row =>
      row.compaction && select(row) ? { ...row, compaction: { ...row.compaction, phase } } : row) } });
  }

  async function drain(sessionId: string) {
    if (draining.has(sessionId)) return;
    draining.add(sessionId);
    try {
      while (!get().composerCompactions?.[sessionId]) {
        const row = get().queuedPrompts[sessionId]?.find(item => item.compaction?.phase === "ready");
        if (!row?.compaction) break;
        const state = get();
        const session = state.sessions.find(item => item.id === sessionId);
        if (!session || !sessionAllows(session, "canPrompt") || (row.draft.fileReferences.length && !sessionAllows(session, "canAttach")) ||
            state.pendingPlans[sessionId]?.status === "pending" || state.personaWrites?.[sessionId]) {
          transition(sessionId, item => item.compaction?.phase === "ready", "held");
          break;
        }
        transition(sessionId, item => item.id === row.id, "sending");
        if (!await push(row, row.compaction.startGoal, row.compaction.selection)) {
          transition(sessionId, item => item.id === row.id || item.compaction?.phase === "ready", "held");
          break;
        }
      }
    } finally {
      draining.delete(sessionId);
    }
  }

  return {
    settle(sessionId: string, ok: boolean) {
      transition(sessionId, row => row.compaction?.phase === "waiting" || row.compaction?.phase === "ready", ok ? "ready" : "held");
      if (ok) void drain(sessionId);
    },
    async retry(row: QueuedPrompt) {
      if (row.compaction?.phase !== "held" || get().composerCompactions?.[row.sessionId]) return;
      transition(row.sessionId, item => item.id === row.id, "ready");
      await drain(row.sessionId);
    },
  };
}
