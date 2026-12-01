import { randomUUID } from "node:crypto";
import type { HostProcess } from "./host-process";
import { inspectReferencedAnswer } from "./referenced-answer-inspection";

import type { IpcMainInvokeEvent, WebContents } from "electron";

/** Local IPC object identity, never a caller-supplied or serializable provenance flag. */
export function createInspectionAdmission() {
  const direct = new WeakSet<object>();
  return {
    observe(event: IpcMainInvokeEvent, main: WebContents | undefined, request: unknown) {
      if (request && typeof request === "object" && main && event.sender === main &&
          event.senderFrame && event.senderFrame === main.mainFrame && event.senderFrame.url === main.getURL()) direct.add(request);
    },
    open(request: object, ...args: Parameters<typeof createAnswerInspectionGrant>) {
      return direct.delete(request) ? createAnswerInspectionGrant(...args) : undefined;
    },
  };
}

type Target = Parameters<typeof inspectReferencedAnswer>[2];
type Query = Parameters<typeof inspectReferencedAnswer>[3];
const MAX_READS = 12;

/** A handle is an opaque index into one direct prompt, not a reusable session capability. */
export function createAnswerInspectionGrant(host: Pick<HostProcess, "call">, sessionId: string, turnId: string, isLive: () => boolean) {
  const targets = new Map<string, Target>();
  let reads = 0;
  return {
    registerAnswer(target: Target) {
      const handle = randomUUID();
      targets.set(handle, target);
      return handle;
    },
    get available() { return targets.size !== 0; },
    async read(params: Record<string, unknown>) {
      const denied = { available: false, reason: "Referenced answer is unavailable for this turn." };
      if (!isLive() || params.sessionId !== sessionId || params.turnId !== turnId || typeof params.handle !== "string") return denied;
      const target = targets.get(params.handle);
      if (!target || (target.sessionId === sessionId && target.turnId === turnId)) return denied;
      const { view, entryId, pointer, offset } = params;
      if (!(view === "answer" || view === "entry" || view === "directory") ||
          (entryId !== undefined && (typeof entryId !== "string" || !entryId || entryId.length > 256)) ||
          (pointer !== undefined && (typeof pointer !== "string" || pointer.length > 1024)) ||
          (offset !== undefined && (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0))) return denied;
      if (reads >= MAX_READS) return { available: false, reason: "This turn's evidence budget is exhausted. Report the remaining uncertainty." };
      reads++;
      const query: Query = { view, entryId, pointer, offset };
      try {
        const result = await inspectReferencedAnswer(host, sessionId, target, query);
        return isLive() ? result : denied;
      } catch {
        // Host errors can contain private fields. Do not send them to the provider.
        return denied;
      }
    },
  };
}
