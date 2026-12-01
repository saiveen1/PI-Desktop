import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import i18n from "i18next";
import { IPC, type CallTraceEntry, type CallTraceReadResult, type CallTraceSettings, type CallTraceTarget } from "@pi-desktop/shared";
import type { SessionSummary, UiMessage } from "@pi-desktop/shared";
import { CallTraceSettingsSection } from "../../src/features/settings/CallTraceSettingsSection";
import { AssistantTurn } from "../../src/features/chat/transcript/AssistantTurn";
import { TranscriptDisclosureProvider } from "../../src/features/chat/transcript/disclosure";
import { RunStatusIndicator } from "../../src/features/chat/transcript/RunStatusIndicator";
import { searchSettings } from "../../src/lib/settings-search";
import { api } from "../../src/lib/api";
import { SlotSessionProvider } from "../../src/plugins/renderer-slots/use-slots";
import { useAppStore } from "../../src/stores/app-store";

function check(value: unknown, message: string) { if (!value) throw new Error(message); }
const settle = () => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

export async function probeCallTrace(host: HTMLElement) {
  const root = createRoot(host);
  const t = (key: string) => i18n.t(key);
  const writes: Array<{ callTrace: Partial<CallTraceSettings> }> = [];
  const lists: CallTraceTarget[] = [];
  const reads: Array<CallTraceTarget & { id: string }> = [];
  let stored: Partial<CallTraceSettings> | undefined;
  let readSettingsFailed = true;
  let saveGate = deferred<void>();
  let nextList = deferred<{ entries: CallTraceEntry[] }>();
  let nextBody = deferred<CallTraceReadResult>();
  Object.assign(window, { piDesktop: {
    platform: "win32",
    async invoke(channel: string, input: unknown) {
      if (channel === IPC.invoke.settingsGet) {
        if (readSettingsFailed) throw new Error("settings read failed");
        return { ok: true, data: { theme: "light", defaultMode: "agent", enterToSend: true, callTrace: stored } };
      }
      if (channel === IPC.invoke.settingsSet) {
        const patch = input as (typeof writes)[number];
        writes.push(patch);
        await saveGate.promise;
        stored = { ...stored, ...patch.callTrace };
        return { ok: true, data: { ok: true } };
      }
      if (channel === IPC.invoke.sessionListCallTrace) {
        lists.push(input as CallTraceTarget);
        return { ok: true, data: await nextList.promise };
      }
      if (channel === IPC.invoke.sessionReadCallTrace) {
        reads.push(input as (typeof reads)[number]);
        return { ok: true, data: await nextBody.promise };
      }
      throw new Error(`Unexpected bridge call ${channel}`);
    },
  } });

  const control = <T extends HTMLElement>(label: string, inside: ParentNode = host) => {
    const node = [...inside.querySelectorAll<T>("button, input")].find(item => item.getAttribute("aria-label") === label || item.textContent === label);
    if (!node) throw new Error(`Missing control: ${label}`);
    return node;
  };
  const toggle = (key: string) => control<HTMLButtonElement>(t(`callTrace.${key}`));
  const numeric = (key: string) => control<HTMLInputElement>(t(`callTrace.${key}`));
  const click = (node: HTMLElement) => flushSync(() => node.click());
  const enterNumber = (node: HTMLInputElement, value: string) => {
    flushSync(() => {
      node.focus();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(node, value);
      node.dispatchEvent(new Event("input", { bubbles: true }));
    });
    flushSync(() => node.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  };

  const hits = searchSettings(t("callTrace.rawNextTurn"), t);
  check(hits.some(hit => hit.tab === "about" && hit.rowKey === "callTrace.rawNextTurn"), "raw capture should be searchable without developer mode");
  const inspectionHits = searchSettings(t("callTrace.allowReferencedInspection"), t);
  check(inspectionHits.some(hit => hit.tab === "about" && hit.rowKey === "callTrace.allowReferencedInspection"), "referenced inspection should be searchable without developer mode");
  flushSync(() => root.render(<CallTraceSettingsSection />));
  await settle();
  check(host.textContent?.includes(t("callTrace.settingsLoadFailed")), "settings read failure must be visible");
  readSettingsFailed = false;
  click(control(t("errors.action.retry")));
  await settle();
  check(host.textContent?.includes(t("callTrace.privacy")), "the privacy notice must be visible");
  check(toggle("enabled").getAttribute("aria-checked") === "true" && toggle("rawNextTurn").getAttribute("aria-checked") === "false", "legacy capture settings must resolve their defaults");
  check(toggle("allowReferencedInspection").getAttribute("aria-checked") === "false", "legacy settings must not opt in");
  check(host.textContent?.includes(t("callTrace.referencedInspectionHint")), "the model service disclosure must be visible");
  check(numeric("maxEntryKiB").value === "256" && numeric("quotaMiB").value === "128" && writes.length === 0, "default limits must load without writing");

  click(toggle("rawNextTurn"));
  check(toggle("rawNextTurn").disabled && host.textContent?.includes(t("callTrace.saving")), "pending arm must disable the control and announce saving");
  await settle();
  check(JSON.stringify(writes[0]) === JSON.stringify({ callTrace: { rawNextTurn: true } }), "arm must write only the edited key");
  saveGate.resolve();
  await settle();
  check(toggle("rawNextTurn").getAttribute("aria-checked") === "true", "armed state must come from the host readback");

  enterNumber(numeric("maxEntryKiB"), "0");
  check(numeric("maxEntryKiB").getAttribute("aria-invalid") === "true" && writes.length === 1, "out-of-range entry size must not save");
  stored = { ...stored, rawNextTurn: false }; // Another session consumed the arm without an event.
  saveGate = deferred();
  enterNumber(numeric("quotaMiB"), "129");
  await settle();
  check(JSON.stringify(writes[1]) === JSON.stringify({ callTrace: { quotaMiB: 129 } }), "editing a limit must not rearm raw capture");
  saveGate.resolve();
  await settle();
  check(numeric("quotaMiB").value === "129" && toggle("rawNextTurn").getAttribute("aria-checked") === "false", "readback must display the consumed arm");

  saveGate = deferred();
  click(toggle("enabled"));
  await settle();
  saveGate.reject(new Error("write failed"));
  await settle();
  check(host.textContent?.includes(t("callTrace.saveFailed")) && toggle("enabled").getAttribute("aria-checked") === "true", "failed writes must leave the saved value visible");
  stored = { ...stored, rawNextTurn: true };
  flushSync(() => window.dispatchEvent(new Event("focus")));
  await settle();
  check(toggle("rawNextTurn").getAttribute("aria-checked") === "true", "window refocus must refresh the one-shot setting");
  flushSync(() => root.render(null));
  stored = { ...stored, rawNextTurn: false };
  flushSync(() => root.render(<CallTraceSettingsSection />));
  await settle();
  check(toggle("rawNextTurn").getAttribute("aria-checked") === "false", "reopening Settings must display the consumed arm");
  saveGate = deferred();
  saveGate.resolve();
  await api.setSettings({ theme: "light", defaultMode: "agent", enterToSend: true, onboardingDismissed: true, callTrace: { rawNextTurn: true } });
  check(!Object.hasOwn(writes.at(-1) ?? {}, "callTrace"), "ordinary settings snapshots must not write back a stale arm");
  click(toggle("allowReferencedInspection"));
  await settle();
  check(JSON.stringify(writes.at(-1)) === JSON.stringify({ callTrace: { allowReferencedInspection: true } }), "opt-in must write only the edited setting");
  check(toggle("allowReferencedInspection").getAttribute("aria-checked") === "true", "opt-in should show Host readback");
  click(toggle("allowReferencedInspection"));
  await settle();
  check(JSON.stringify(writes.at(-1)) === JSON.stringify({ callTrace: { allowReferencedInspection: false } }), "opt-out must write only the edited setting");
  check(toggle("allowReferencedInspection").getAttribute("aria-checked") === "false", "opt-out should show Host readback");

  let activeTarget = "";
  let phase = "initial open";
  const renderTurn = (sessionId: string, turnId: string, remote = false) => {
    activeTarget = `${sessionId}/${turnId}`;
    flushSync(() => root.render(<RunStatusIndicator label={t("chat.runDetails.title")} summary trace={{ sessionId, turnId, remote }} />));
  };
  const tracePanel = () => {
    const panel = document.querySelector<HTMLElement>(".run-call-trace");
    if (!panel) {
      const trigger = host.querySelector<HTMLElement>(".run-status-trigger");
      const rect = trigger?.getBoundingClientRect();
      throw new Error(`Run details must show the call trace panel: ${phase}, ${activeTarget}, expanded=${trigger?.getAttribute("aria-expanded")}, anchor=${rect?.top}…${rect?.bottom}, list/read=${lists.length}/${reads.length}`);
    }
    return panel;
  };
  const openRun = () => click(control(t("chat.runDetails.title")));
  const escape = () => flushSync(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  const firstEntry = () => {
    const button = tracePanel().querySelector<HTMLButtonElement>("button[data-trace-entry]");
    if (!button) throw new Error("Readable entry must have an expand button");
    return button;
  };
  const at = Date.parse("2026-11-06T10:00:00Z");
  const entries: CallTraceEntry[] = [
    { id: "request", kind: "request", attempt: 2, at, format: "json", state: "truncated" },
    ...Array.from({ length: 8 }, (_, i): CallTraceEntry => ({ id: `response-${i}`, kind: "response", attempt: 2, at, format: "json", state: "complete" })),
    { id: "retry", kind: "error", attempt: 3, at, format: "text", state: "complete" },
    { id: "missing", kind: "raw", attempt: 2, at, format: "text", state: "unavailable" },
    { id: "gone", kind: "toolResult", attempt: 2, at, format: "text", state: "evicted" },
  ];
  renderTurn("local-a", "turn-a");
  check(lists.length === 0 && reads.length === 0, "closed details must not request a trace");
  openRun();
  await settle();
  check(lists[0]?.sessionId === "local-a" && lists[0]?.turnId === "turn-a" && reads.length === 0, "opening must query only the selected turn’s metadata");
  check(tracePanel().textContent?.includes(t("callTrace.listLoading")), "pending list must show loading");
  phase = "list failure and retry";
  nextList.reject(new Error("list failed"));
  await settle();
  check(tracePanel().textContent?.includes(t("callTrace.listFailed")), "list failure must be visible");
  nextList = deferred();
  click(control(t("errors.action.retry"), tracePanel()));
  await settle();
  nextList.resolve({ entries });
  await settle();
  const attempts = tracePanel().querySelectorAll<HTMLButtonElement>("button[data-trace-attempt]");
  check(attempts.length === 2 && !tracePanel().querySelector("[data-trace-entry]"), "show only collapsed attempts, not every recorded frame");
  check(attempts[1].textContent?.includes(t("callTrace.kind.error")), "a collapsed attempt should expose a recorded error");
  click(attempts[0]);
  const responses = tracePanel().querySelector<HTMLButtonElement>("button[data-trace-responses]")!;
  check(responses?.textContent?.includes("8") && tracePanel().querySelectorAll("button[data-trace-entry]").length === 1, "group consecutive responses and keep unavailable entries noninteractive");
  click(responses);
  check(tracePanel().querySelectorAll("button[data-trace-entry]").length === 9 && reads.length === 0, "opening groups must not fetch any body");
  click(attempts[1]);
  check(!tracePanel().contains(responses) && reads.length === 0, "switching attempts must discard the previous group");
  click(attempts[0]);
  check(reads.length === 0 && firstEntry().textContent?.includes(t("callTrace.state.truncated")), "metadata must expose truncation without reading a body");
  phase = "body failure and retry";
  click(firstEntry());
  await settle();
  check(reads[0]?.id === "request" && reads[0]?.turnId === "turn-a", "explicit expansion must request exactly that body");
  nextBody.reject(new Error("read failed"));
  await settle();
  check(tracePanel().textContent?.includes(t("callTrace.bodyFailed")), "body failure must be visible");
  nextBody = deferred();
  click(control(t("errors.action.retry"), tracePanel()));
  await settle();
  const text = '<img src=x onerror="document.body.remove()">';
  nextBody.resolve({ body: text, state: "truncated" });
  await settle();
  check(tracePanel().querySelector("pre")?.textContent === text && !tracePanel().querySelector("img"), "bodies must render as inert text");

  phase = "JSON and exact source";
  const json = '{"result":{"items":[1,2]}}';
  click(firstEntry());
  nextBody = deferred();
  click(firstEntry());
  nextBody.resolve({ body: json, state: "complete" });
  await settle();
  check(tracePanel().querySelector("pre")?.textContent === JSON.stringify(JSON.parse(json), null, 2), "complete JSON must be readable when expanded");
  click(control(t("callTrace.showSource"), tracePanel()));
  check(tracePanel().querySelector("pre")?.textContent === json, "exact source must remain available");
  for (const body of ["{not json", ""]) {
    click(firstEntry());
    nextBody = deferred();
    click(firstEntry());
    nextBody.resolve({ body, state: "complete" });
    await settle();
    check(tracePanel().querySelector("pre")?.textContent === body, "invalid or empty JSON must be preserved exactly");
  }

  phase = "collapse and session switch";
  click(firstEntry());
  check(!tracePanel().querySelector("pre"), "collapse must discard the body");
  nextBody = deferred();
  click(firstEntry());
  await settle();
  renderTurn("local-b", "turn-a"); // Same turn ID in another session must not reuse content.
  check(!document.querySelector(".run-call-trace"), "session switch must close the old trace immediately");
  const lateBody = nextBody;
  nextList = deferred();
  openRun();
  lateBody.resolve({ body: "late private body", state: "complete" });
  nextList.resolve({ entries: [] });
  await settle();
  check(tracePanel().textContent?.includes(t("callTrace.empty")) && !tracePanel().textContent?.includes("late private body"), "old or untraced turns must not inherit a late body");

  escape();
  nextList = deferred();
  openRun();
  await settle();
  const lateList = nextList;
  const requestCount = lists.length;
  phase = "remote session";
  renderTurn("remote:other", "turn-a", true);
  openRun();
  lateList.resolve({ entries });
  await settle();
  check(lists.length === requestCount && tracePanel().textContent?.includes(t("callTrace.remote")) && !tracePanel().querySelector("li"), "remote details must not request or inherit trace metadata");

  const previousSessions = useAppStore.getState().sessions;
  const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  const copied: string[] = [];
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (text: string) => { copied.push(text); } } });
  const answer: UiMessage = { id: "answer:2/3", turnId: "turn-a", role: "assistant", content: "Example answer", status: "complete", createdAt: new Date(at).toISOString() };
  const local: SessionSummary = { id: "local-a", source: "desktop", title: "Example", messageCount: 2, mode: "agent", thinkingLevel: "off", permissionMode: "inherit", createdAt: answer.createdAt, updatedAt: answer.createdAt };
  const renderAnswer = (session: SessionSummary, message: UiMessage, isActive = false) => {
    nextList = deferred();
    nextList.resolve({ entries: [] });
    flushSync(() => {
      useAppStore.setState({ sessions: [session] });
      root.render(<SlotSessionProvider sessionId={session.id}>
        <TranscriptDisclosureProvider sessionId={session.id}>
          <AssistantTurn entry={{ kind: "assistant-turn", id: message.id, parts: [{ kind: "message", message }] }} isActive={isActive} />
        </TranscriptDisclosureProvider>
      </SlotSessionProvider>);
    });
  };
  const copyLabel = t("callTrace.copyDiagnosticReference");
  const copyAction = () => document.querySelector<HTMLButtonElement>(`button[aria-label="${copyLabel}"]`);
  try {
    phase = "copy exact answer";
    renderAnswer(local, answer);
    check(!copyAction() && copied.length === 0, "the reference must be an explicit Run details action");
    openRun();
    await settle();
    const readsBeforeCopy = reads.length;
    click(control(copyLabel, tracePanel()));
    check(copied[0] === "pi-desktop://session/local-a/answer/answer%3A2%2F3" && reads.length === readsBeforeCopy, "copy must write only the exact answer URL without reading a trace body");
    escape();

    for (const [session, message] of [
      [{ ...local, id: "remote:other", source: "remote" }, answer],
      [{ ...local, source: "pi-native" }, answer],
      [local, { ...answer, agentName: "worker", nestedParentToolCallId: "call" }],
      [local, { ...answer, status: "streaming" }],
    ] as const) {
      renderAnswer(session, message);
      openRun();
      await settle();
      check(!copyAction(), "nonlocal or nonterminal main answers must not offer a reference");
      escape();
    }
    renderAnswer(local, { ...answer, turnId: undefined });
    check(!copyAction() && !host.querySelector(".run-status-trigger"), "a reply without a durable turn must not offer a reference");
  } finally {
    useAppStore.setState({ sessions: previousSessions });
    if (clipboard) Object.defineProperty(navigator, "clipboard", clipboard);
    else Reflect.deleteProperty(navigator, "clipboard");
  }
  flushSync(() => root.unmount());
  return true;
}
