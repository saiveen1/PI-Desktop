import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import type { i18n } from "i18next";
import { I18nextProvider } from "react-i18next";
import { IPC, type AgentEvent, type AgentQueuePushRequest, type QueuedTurnSummary } from "@pi-desktop/shared";
import { Composer } from "../../apps/desktop/src/components/Composer";
import { readEditorValue } from "../../apps/desktop/src/features/chat/composer/editor";
import { api } from "../../apps/desktop/src/lib/api";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";

function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

const paint = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
const settle = async () => { await paint(); await paint(); };

export async function verifyComposerCompactionQueue(i18n: i18n) {
  const sessionId = "composer-compaction-queue-fixture";
  const providerId = "fixture-provider";
  const modelId = "fixture-model";
  const createdAt = "2026-01-01T00:00:00Z";
  const textA = "Review the first change";
  const textB = "Draft the next change";
  const store = useAppStore.getState();
  const previousBridge = window.piDesktop;
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const emit = (channel: string, payload: unknown) => {
    for (const listener of listeners.get(channel) ?? []) listener(payload);
  };
  const compactionEvent = (event: AgentEvent) => emit(IPC.event.agentMessage, { sessionId, ts: Date.now(), event });
  const deliveryCalls: { channel: string; sessionId: string; content: string }[] = [];
  let entries: QueuedTurnSummary[] = [];
  let compactRequested = false;
  let replyReleased = false;
  let releaseReply!: () => void;
  const compactReply = new Promise<void>((resolve) => { releaseReply = resolve; });
  window.piDesktop = {
    platform: "win32",
    channels: IPC,
    on(channel, listener) {
      const handlers = listeners.get(channel) ?? new Set();
      handlers.add(listener);
      listeners.set(channel, handlers);
      return () => { handlers.delete(listener); };
    },
    async invoke<T>(channel: string, request?: unknown) {
      const ok = (data: unknown) => ({ ok: true as const, data: data as T });
      switch (channel) {
        case IPC.invoke.agentCompact:
          assert((request as { sessionId: string }).sessionId === sessionId, "compaction must target the fixture session");
          compactRequested = true;
          await compactReply;
          return ok({ accepted: true });
        case IPC.invoke.agentQueueList:
          return ok({ entries });
        case IPC.invoke.agentQueuePush:
        case IPC.invoke.agentPrompt:
        case IPC.invoke.agentSteer: {
          const { sessionId: target, content } = request as AgentQueuePushRequest;
          deliveryCalls.push({ channel, sessionId: target, content });
          assert(replyReleased && channel === IPC.invoke.agentQueuePush, `unexpected delivery via ${channel}`);
          const entry = { id: "accepted-a", sessionId: target, content, position: 1, createdAt };
          entries = [entry];
          return ok(entry);
        }
        case IPC.invoke.modesRunGet:
          return ok({ run: null });
        case IPC.invoke.backgroundTasksList:
          return ok({ tasks: [], version: 0 });
        case IPC.invoke.todosGet:
          return ok({ sessionId, todos: [], revision: 0, updatedAt: 0 });
        default:
          throw new Error(`Unexpected Composer IPC: ${channel}`);
      }
    },
  };

  const offAgentEvent = api.onAgentEvent(store.handleAgentEvent);
  const offQueueChanged = api.onAgentQueueChanged(store.applyQueueChanged);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  let compaction: Promise<void> | undefined;
  try {
    useAppStore.setState({
      activeSessionId: sessionId,
      sessions: [{
        id: sessionId, title: "Compaction queue fixture", source: "desktop", messageCount: 0,
        mode: "agent", permissionMode: "ask", thinkingLevel: "off", providerId, modelId,
        createdAt, updatedAt: createdAt,
      }],
      providers: [{
        id: providerId, name: "Fixture", vendorKey: "custom", type: "openai_compatible",
        protocol: "openai_compatible", enabled: true, authKind: "none", hasSecret: false,
        models: [{ id: modelId, contextWindow: 32_000, maxTokens: 4_000, thinkingLevels: [], defaultThinkingLevel: null }],
        supportsReasoning: false, supportedThinkingLevels: [], createdAt, updatedAt: createdAt,
      }],
    });
    flushSync(() => root.render(<I18nextProvider i18n={i18n}><Composer /></I18nextProvider>));
    const editor = host.querySelector<HTMLElement>('[role="textbox"][contenteditable="true"]');
    assert(editor, "the real Composer contenteditable must render");
    const type = (text: string) => {
      editor.focus();
      flushSync(() => assert(document.execCommand("insertText", false, text), "could not type into Composer"));
      assert(readEditorValue(editor) === text, `the real editor must contain ${JSON.stringify(text)}`);
    };
    const rows = () => host.querySelectorAll('[role="list"] [role="listitem"]');
    const expectQueuedA = () => {
      const visibleRows = rows();
      assert(visibleRows.length === 1 && visibleRows[0].textContent?.includes(textA), "Composer must show exactly one queue row containing A");
    };
    const expectNoDelivery = (message: string) => assert(deliveryCalls.length === 0, message);

    compaction = store.compactContext();
    assert(compactRequested, "manual compaction must reach IPC");
    flushSync(() => compactionEvent({ type: "compaction_start", reason: "manual" }));
    type(textA);
    const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    flushSync(() => editor.dispatchEvent(enter));
    assert(enter.defaultPrevented, "Composer must handle Enter as Send");
    assert(readEditorValue(editor) === "", "Enter during compaction must immediately clear A from the editor");
    expectQueuedA();
    expectNoDelivery("A must not reach the Host on Enter while compaction is pending");

    type(textB);
    await settle();
    expectQueuedA();
    expectNoDelivery("A must not reach the Host while compaction is pending and B is being drafted");

    compactionEvent({ type: "compaction_end", reason: "manual", ok: true, willRetry: false });
    await settle();
    expectNoDelivery("the completion event must not deliver A before the manual compaction IPC reply");
    replyReleased = true;
    releaseReply();
    await compaction;
    await settle();
    assert(deliveryCalls.length === 1 && deliveryCalls[0].channel === IPC.invoke.agentQueuePush &&
      deliveryCalls[0].sessionId === sessionId && deliveryCalls[0].content === textA,
    `the Host must receive exactly one queue push for A: ${JSON.stringify(deliveryCalls)}`);

    // The Host consumes the accepted entry and publishes its authoritative queue.
    entries = [];
    emit(IPC.event.agentQueueChanged, { sessionId, entries });
    await settle();
    assert(rows().length === 0, "the delivered entry must leave the visible queue");
    assert(deliveryCalls.length === 1, "queue consumption must not dispatch A again or dispatch B");
    assert(editor.isConnected && readEditorValue(editor) === textB, "B must stay in the real editor after A is delivered");
  } finally {
    releaseReply();
    await compaction;
    root.unmount();
    host.remove();
    offQueueChanged();
    offAgentEvent();
    window.piDesktop = previousBridge;
    useAppStore.setState(store, true);
  }
}
