import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { createInstance } from "i18next";
import { en } from "@pi-desktop/i18n";
import { IPC, type QueuedTurnSummary } from "@pi-desktop/shared";
import { ComposerStatus } from "../../apps/desktop/src/features/chat/composer/ComposerStatus";
import { readComposerDraftRevision } from "../../apps/desktop/src/lib/composer-draft-cache";
import { beginComposerCompaction } from "../../apps/desktop/src/stores/runtime/composer-compaction";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";

const i18n = createInstance();
const sessionId = "queue-fixture";
function assert(value: unknown, message: string): asserts value { if (!value) throw new Error(message); }
const settle = () => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
function Fixture() {
  const queued = useAppStore(state => state.queuedPrompts[sessionId]);
  const state = useAppStore.getState();
  return <ComposerStatus t={i18n.t} queuedPrompts={queued ?? []} removeQueuedPrompt={state.removeQueuedPrompt} moveQueuedPrompt={state.moveQueuedPrompt} editQueuedPrompt={state.editQueuedPrompt} sendQueuedNow={state.sendQueuedNow} approvalPending={false} droppedDirectories={[]} openDroppedFolderAsProject={async () => {}} insertDroppedDirectoryPaths={() => {}} dismissDroppedDirectories={() => {}} />;
}

Object.assign(globalThis, { maintenanceProbe: async () => {
  await i18n.init({ lng: "en", resources: { en: { translation: en } }, interpolation: { escapeValue: false } });
  const queued = (id: string): QueuedTurnSummary => ({ id, sessionId, content: id, createdAt: "2026-01-01T00:00:00Z" });
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  let reads = 0;
  window.piDesktop = { platform: "win32", channels: IPC, on: () => () => {}, invoke: async <T,>(channel: string) => {
    assert(channel === IPC.invoke.agentQueueList, `Unexpected API ${channel}`);
    if (++reads === 1) await waiting;
    return { ok: true, data: { entries: [queued("first"), queued("second")] } as T };
  } };
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  const store = useAppStore.getState();
  store.applyQueueChanged({ sessionId, entries: [queued("first"), queued("second")] });
  flushSync(() => root.render(<Fixture />));
  try {
    assert(host.querySelectorAll("[data-testid=queued-prompt]").length === 2, "initial queued prompts render");
    const reading = store.refreshQueuedPrompts(sessionId);
    store.applyQueueChanged({ sessionId, entries: [queued("second")] });
    await settle();
    assert(host.querySelectorAll("[data-testid=queued-prompt]").length === 1, "delivered prompt leaves visible queue");
    release(); await reading; await settle();
    assert(host.querySelectorAll("[data-testid=queued-prompt]").length === 1 && host.textContent?.includes("second"), "old response cannot restore delivered prompt");
    await store.refreshQueuedPrompts(sessionId); await settle();
    assert(host.querySelectorAll("[data-testid=queued-prompt]").length === 2, "later authoritative refresh still works");
    useAppStore.setState({ activeSessionId: sessionId });
    const gate = beginComposerCompaction({ get: useAppStore.getState, set: useAppStore.setState }, sessionId, "event");
    const waitingSend = gate.wait("review the attachment", readComposerDraftRevision(sessionId));
    await settle();
    const row = Array.from(host.querySelectorAll<HTMLElement>("[role=listitem]"))
      .find(item => item.textContent?.includes("review the attachment"));
    assert(row?.classList.contains("composer-queued-prompt") && row.querySelector("[role=status]")?.textContent === i18n.t("chat.sendNowPending"), "compaction uses an inline waiting queue row");
    const cancel = row.querySelector<HTMLButtonElement>("button");
    assert(cancel?.getAttribute("aria-label") === i18n.t("common.cancel"), "waiting row exposes cancel");
    cancel.click(); await settle();
    assert(!row.isConnected && host.querySelectorAll("[role=listitem]").length === 2, "cancel removes only the waiting row");
    assert(await waitingSend === false && useAppStore.getState().composerCompactions[sessionId] === gate, "cancel withdraws delivery, not compaction");
    gate.finish(true);
    return { ok: true, reads };
  } finally { root.unmount(); host.remove(); }
} });
