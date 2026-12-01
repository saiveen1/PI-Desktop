import type { StoreAccess } from "../slices/types";

/** Manual compaction releases only after the Host relinquishes its reservation. */
export function beginComposerCompaction({ get, set }: StoreAccess, sessionId: string, owner: "ipc" | "event", turnId?: string) {
  const current = get().composerCompactions?.[sessionId];
  if (current) return current;
  let cancelled = false;
  const gate: ComposerCompaction = {
    owner, turnId,
    cancel() { cancelled = true; },
    finish(ok) {
      if (get().composerCompactions?.[sessionId] !== gate) return;
      set((state) => {
        const next = { ...state.composerCompactions };
        delete next[sessionId];
        return { composerCompactions: next };
      });
      get().settleCompactionQueue(sessionId, ok && !cancelled);
    },
  };
  set((state) => ({ composerCompactions: { ...state.composerCompactions, [sessionId]: gate } }));
  return gate;
}

export type ComposerCompaction = {
  owner: "ipc" | "event";
  turnId?: string;
  cancel(): void;
  finish(ok: boolean): void;
};
