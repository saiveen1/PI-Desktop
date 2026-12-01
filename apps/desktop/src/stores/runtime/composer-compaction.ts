import type { StoreAccess } from "../slices/types";

/** One explicit send intent per checkpoint. The editable draft stays in the composer. */
export function beginComposerCompaction({ get, set }: StoreAccess, sessionId: string, owner: "ipc" | "event", turnId?: string) {
  const current = get().composerCompactions?.[sessionId];
  if (current) return current;
  let waiting: ((ok: boolean) => void) | undefined;
  let cancelled = false;
  const gate: ComposerCompaction = {
    owner, turnId,
    wait(label: string, revision: number) {
      waiting?.(false);
      if (cancelled) return Promise.resolve(false);
      return new Promise<boolean>((resolve) => {
        const intent = { sessionId, label, revision, cancel: () => {
          if (get().pendingCompactionSend === intent) waiting?.(false);
        } };
        waiting = (ok) => {
          waiting = undefined;
          if (get().pendingCompactionSend === intent) set({ pendingCompactionSend: undefined });
          resolve(ok);
        };
        set({ pendingCompactionSend: intent });
      });
    },
    cancel() { cancelled = true; waiting?.(false); waiting = undefined; },
    finish(ok) {
      if (get().composerCompactions?.[sessionId] !== gate) return;
      set((state) => {
        const next = { ...state.composerCompactions };
        delete next[sessionId];
        return { composerCompactions: next };
      });
      waiting?.(ok && !cancelled);
      waiting = undefined;
    },
  };
  set((state) => ({ composerCompactions: { ...state.composerCompactions, [sessionId]: gate } }));
  return gate;
}

export type ComposerCompaction = {
  owner: "ipc" | "event";
  turnId?: string;
  wait(label: string, revision: number): Promise<boolean>;
  cancel(): void;
  finish(ok: boolean): void;
};
