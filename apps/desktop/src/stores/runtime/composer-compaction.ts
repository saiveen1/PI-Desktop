import type { StoreAccess } from "../slices/types";

/** One explicit send intent per checkpoint. The editable draft stays in the composer. */
export function beginComposerCompaction({ get, set }: StoreAccess, sessionId: string, owner: "ipc" | "event", turnId?: string) {
  const current = get().composerCompactions?.[sessionId];
  if (current) return current;
  let waiting: ((ok: boolean) => void) | undefined;
  let cancelled = false;
  const gate: ComposerCompaction = {
    owner, turnId,
    wait() {
      waiting?.(false);
      return cancelled ? Promise.resolve(false) : new Promise<boolean>((resolve) => { waiting = resolve; });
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
  wait(): Promise<boolean>;
  cancel(): void;
  finish(ok: boolean): void;
};
