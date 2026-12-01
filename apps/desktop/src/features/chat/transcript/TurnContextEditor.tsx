import type { TurnContextMessage, TurnContextPage, TurnContextSelection, TurnContextSnapshot } from "@pi-desktop/shared";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, Checkbox, Field, Select, Textarea } from "../../../components/ui";
import { IconChevronDown, IconChevronRight } from "../../../components/icons";
import { api } from "../../../lib/api";
import { useAppStore } from "../../../stores/app-store";
import { canEditTurnContext, getTurnContextAnchor } from "../../../stores/runtime/transcript-action";
import { createContextRows, hasOpaqueThinking, isIncludedContextBlock, parseContextArgs, proposeContextEdits, type ContextBlock } from "./turn-context-draft";

const CONTEXT_PAGE_SIZE = 64;

function contextError(error: unknown, fallback: "loadFailed" | "selectionFailed" | "saveFailed", paged = false) {
  const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
  if (code === "LIMIT_EXCEEDED") return fallback === "saveFailed" ? "turnContext.saveLimit" : "turnContext.loadLimit";
  if (paged && code === "CONFLICT") return "turnContext.contextChanged";
  return `turnContext.${fallback}` as const;
}

function assertSnapshot(snapshot: TurnContextSnapshot, sessionId: string, anchorMessageId: string) {
  if (snapshot.sessionId !== sessionId || snapshot.anchorMessageId !== anchorMessageId) throw new Error("Mismatched turn context");
  const { page, messages } = snapshot;
  if (page && (!page.entries.some((entry) => entry.messageId === page.selectedMessageId) ||
    (page.oversized ? messages.length !== 0 : messages.length !== 1 || messages[0]?.messageId !== page.selectedMessageId))) {
    throw new Error("Mismatched turn context selection");
  }
}

function createDraft(snapshot: TurnContextSnapshot) {
  const rows = createContextRows(snapshot.messages);
  return { snapshot, rows, initialRows: rows };
}

export function useTurnContextEditor(sessionId: string, anchorMessageId?: string) {
  const { t } = useTranslation();
  const editable = useAppStore((state) => anchorMessageId !== undefined && canEditTurnContext(state, sessionId, anchorMessageId));
  const [loading, setLoading] = useState(false);
  const [snapshot, setSnapshot] = useState<TurnContextSnapshot | null>(null);
  const owner = useRef<AbortController | null>(null);
  useEffect(() => () => owner.current?.abort(), [sessionId, anchorMessageId]);

  const begin = async () => {
    if (!anchorMessageId || owner.current || !canEditTurnContext(useAppStore.getState(), sessionId, anchorMessageId)) return;
    const request = new AbortController();
    owner.current = request;
    setLoading(true);
    // Catch even a batched A → B → A navigation while awaiting the Host.
    const unsubscribe = useAppStore.subscribe((state, previous) => {
      if (state.activeSessionId !== previous.activeSessionId ||
        state.selectingSessionId !== previous.selectingSessionId || state.page !== previous.page ||
        state.transcriptViews[sessionId]?.focus !== previous.transcriptViews[sessionId]?.focus ||
        !getTurnContextAnchor(state, sessionId, anchorMessageId) ||
        (state.messages !== previous.messages && state.messages.findLast((message) => message.role !== "system")?.id !==
          previous.messages.findLast((message) => message.role !== "system")?.id)) {
        request.abort();
      }
    });
    request.signal.addEventListener("abort", () => {
      unsubscribe();
      owner.current = null;
      setLoading(false);
      setSnapshot(null);
    }, { once: true });
    try {
      const result = await api.getTurnContext({ sessionId, anchorMessageId, view: "adaptive" });
      if (request.signal.aborted) return;
      if (!canEditTurnContext(useAppStore.getState(), sessionId, anchorMessageId)) {
        request.abort();
        return;
      }
      assertSnapshot(result.snapshot, sessionId, anchorMessageId);
      setSnapshot(result.snapshot);
      setLoading(false);
    } catch (error) {
      if (request.signal.aborted) return;
      useAppStore.getState().showToast(t(contextError(error, "loadFailed")), { variant: "error" });
      request.abort();
    }
  };
  const active = snapshot?.sessionId === sessionId && snapshot.anchorMessageId === anchorMessageId ? snapshot : null;
  return { editable, loading, snapshot: active, signal: active ? owner.current?.signal : undefined, begin, cancel: () => owner.current?.abort() };
}

function ContextValues({ source, block }: { source: TurnContextMessage; block: ContextBlock }) {
  const { t } = useTranslation();
  return block.kind === "tool" ? <>
    <span>{t("turnContext.args")}</span><pre>{block.args}</pre>
    <span>{t("turnContext.result")}</span><pre>{block.value || t("turnContext.emptyText")}</pre>
  </> : <pre>{block.value || t(hasOpaqueThinking(source, block) ? "turnContext.opaque" : "turnContext.emptyText")}</pre>;
}

function ContextDirectory({ page, pickerId, disabled, navigate }: {
  page: TurnContextPage;
  pickerId: string;
  disabled: boolean;
  navigate: (view: TurnContextSelection) => void;
}) {
  const { t } = useTranslation();
  const { offset, entries, selectedMessageId, total } = page;
  return <>
    <Field label={t("turnContext.pageMessage")}>
      <Select id={pickerId} value={selectedMessageId} disabled={disabled}
        onChange={(event) => navigate({ offset, messageId: event.currentTarget.value })}>
        {entries.map((entry, index) => {
          const label = entry.role === "tool" ? (entry.toolName ? t("turnContext.pageTool", { name: entry.toolName }) : t("turnContext.tool"))
            : t(entry.final ? "turnContext.final" : "turnContext.pageAssistant");
          return <option key={entry.messageId} value={entry.messageId}>
            {t("turnContext.pageEntry", { number: offset + index + 1, label })}
          </option>;
        })}
      </Select>
    </Field>
    <div className="turn-context-toolbar">
      <Button type="button" size="sm" variant="ghost" disabled={disabled || offset === 0}
        onClick={() => navigate({ offset: Math.max(0, offset - CONTEXT_PAGE_SIZE) })}>{t("turnContext.pagePrevious")}</Button>
      <Button type="button" size="sm" variant="ghost" disabled={disabled || offset + entries.length >= total}
        onClick={() => navigate({ offset: offset + CONTEXT_PAGE_SIZE })}>{t("turnContext.pageNext")}</Button>
      <p role="status">{t("turnContext.pageRange", { first: offset + 1, last: offset + entries.length, total })}</p>
    </div>
  </>;
}

export function TurnContextEditor({ snapshot: initialSnapshot, editable, signal, cancel }: {
  snapshot: TurnContextSnapshot;
  editable: boolean;
  signal: AbortSignal;
  cancel: () => void;
}) {
  const { t } = useTranslation();
  const titleId = useId();
  const scroll = useRef<HTMLDivElement>(null);
  const [{ snapshot, rows, initialRows }, setDraft] = useState(() => createDraft(initialSnapshot));
  const updateRows = (update: (previous: typeof rows) => typeof rows) =>
    setDraft((draft) => ({ ...draft, rows: update(draft.rows) }));
  const [preview, setPreview] = useState(false);
  const [processOpen, setProcessOpen] = useState(false);
  const [restoreAll, setRestoreAll] = useState(false);
  const [excludeHistoryThinking, setExcludeHistoryThinking] = useState(false);
  const [excludePreviousTurns, setExcludePreviousTurns] = useState(snapshot.excludePreviousTurns === true);
  const [saving, setSaving] = useState(false);
  const [reading, setReading] = useState(false);
  const [error, setError] = useState<ReturnType<typeof contextError> | null>(null);
  const stale = error === "turnContext.contextChanged";
  const inFlight = useRef<"read" | "save" | null>(null);
  const { page, sessionId, anchorMessageId, revision } = snapshot;
  const pickerId = `${titleId}-message`;
  const busy = saving || reading;
  const view = page && { offset: page.offset, messageId: page.selectedMessageId };
  useLayoutEffect(() => {
    (scroll.current?.querySelector<HTMLTextAreaElement>('[data-context-kind="final"] textarea') ??
      document.getElementById(pickerId))?.focus();
  }, [pickerId]);

  const blockList = rows.flatMap(({ source, blocks, originals }, rowIndex) => blocks.map((block, index) => ({
    source, block, original: originals[index], rowIndex, index, key: `${source.messageId}:${block.kind}`,
  })));
  const bulkExclude = !page && snapshot.isLatestTurn && excludeHistoryThinking;
  const included = blockList.filter(({ source, block }) => !(bulkExclude && block.kind === "thinking") && isIncludedContextBlock(source, block));
  const final = blockList.find(({ block }) => block.kind === "final");
  const process = blockList.filter(({ block }) => block.kind !== "final");
  const { edits, restore, invalid } = proposeContextEdits(rows, !page && restoreAll, !page && !bulkExclude);
  const boundaryChanged = !page && excludePreviousTurns !== (snapshot.excludePreviousTurns === true);
  // Invalid JSON and formatting-only drafts must not be lost either.
  const dirty = Boolean(page && rows.some(({ blocks }, rowIndex) => blocks.some((block, index) => {
    const initial = initialRows[rowIndex].blocks[index];
    return block !== initial && (block.excluded !== initial.excluded || block.value !== initial.value ||
      (block.kind === "tool" && initial.kind === "tool" && block.args !== initial.args));
  })));
  const canNavigate = editable && !busy && !dirty && !stale;
  const canSave = editable && !busy && !invalid && !stale && (page
    ? !page.oversized && edits.length === 1 && edits[0].messageId === page.selectedMessageId
    : edits.length > 0 || restore || bulkExclude || boundaryChanged);
  const navigate = async (selection: TurnContextSelection) => {
    if (!page || !canNavigate || inFlight.current || signal.aborted ||
      !canEditTurnContext(useAppStore.getState(), sessionId, anchorMessageId) ||
      (page.offset === selection.offset && page.selectedMessageId === selection.messageId)) return;
    inFlight.current = "read";
    setReading(true);
    setError(null);
    const isEditable = () => canEditTurnContext(useAppStore.getState(), sessionId, anchorMessageId);
    // A busy period may start and finish before the read returns.
    let interrupted = false;
    const unsubscribe = useAppStore.subscribe(() => { interrupted ||= !isEditable(); });
    signal.addEventListener("abort", unsubscribe, { once: true });
    const canAccept = () => !signal.aborted && !interrupted && isEditable();
    try {
      const { snapshot: next } = await api.getTurnContext({ sessionId, anchorMessageId, view: selection });
      if (!canAccept()) return;
      assertSnapshot(next, sessionId, anchorMessageId);
      if (next.revision !== revision) {
        setError("turnContext.contextChanged");
        return;
      }
      if (!next.page || next.page.offset !== selection.offset ||
        next.page.selectedMessageId !== (selection.messageId ?? next.page.entries[0]?.messageId)) {
        throw new Error("Mismatched turn context selection");
      }
      setDraft(createDraft(next));
      setPreview(false);
      if (scroll.current) scroll.current.scrollTop = 0;
    } catch (failure) {
      if (canAccept()) {
        setError(contextError(failure, "selectionFailed", true));
      }
    } finally {
      unsubscribe();
      signal.removeEventListener("abort", unsubscribe);
      if (!signal.aborted) {
        inFlight.current = null;
        setReading(false);
      }
    }
  };
  const save = async () => {
    if (!canSave || inFlight.current || signal.aborted ||
      !canEditTurnContext(useAppStore.getState(), sessionId, anchorMessageId)) return;
    inFlight.current = "save";
    setSaving(true);
    setError(null);
    try {
      const saved = await useAppStore.getState().editTurnContext({
        sessionId, anchorMessageId, expectedRevision: revision, edits, ...(view ? { view } : {}), ...(restore ? { restore } : {}),
        ...(bulkExclude ? { excludeHistoryThinking: true } : {}),
        ...(boundaryChanged ? { excludePreviousTurns } : {}),
      }, signal);
      if (signal.aborted) return;
      if (saved) cancel();
      else setError("turnContext.saveFailed");
    } catch (failure) {
      if (!signal.aborted) setError(contextError(failure, "saveFailed", Boolean(page)));
    } finally {
      if (!signal.aborted) {
        inFlight.current = null;
        setSaving(false);
      }
    }
  };
  const change = (rowIndex: number, index: number, block: ContextBlock) => {
    if (inFlight.current || signal.aborted || stale) return;
    updateRows((previous) => previous.map((row, i) =>
      i === rowIndex ? { ...row, blocks: row.blocks.map((item, j) => j === index ? block : item) } : row));
  };
  const shortcut = (mode: "thinking" | "final" | "restore") => {
    if (page || inFlight.current || signal.aborted) return;
    if (mode === "restore") {
      setRestoreAll(true);
      setExcludeHistoryThinking(false);
    }
    updateRows((previous) => previous.map((row) => ({
      ...row, blocks: mode === "restore" ? row.originals : row.blocks.map((block) => ({
        ...block, excluded: mode === "final" ? block.kind !== "final" : block.kind === "thinking" || block.excluded,
      })),
    })));
  };

  const renderBlock = ({ source, block, original, rowIndex, index, key }: (typeof blockList)[number]) => {
    const label = block.kind === "tool" ? source.toolName || t("turnContext.tool") : t(`turnContext.${block.kind}`);
    const argsInvalid = block.kind === "tool" && !parseContextArgs(block.args);
    const excludedByHistory = bulkExclude && block.kind === "thinking";
    const argsErrorId = `${titleId}-${rowIndex}-args-error`;
    return <li key={key} className="turn-context-block" data-context-kind={block.kind}>
      <div className="turn-context-row">
        <h4>{label}</h4>
        {!preview && <Checkbox label={t("turnContext.include")} aria-label={t("turnContext.includeBlock", { label })}
          checked={!excludedByHistory && !block.excluded} disabled={busy || stale || excludedByHistory}
          onChange={(event) => change(rowIndex, index, { ...block, excluded: !event.currentTarget.checked })} />}
      </div>
      {preview ? <ContextValues source={source} block={block} /> : <>
        {block.kind === "tool" && <Field label={t("turnContext.args")}>
          <Textarea className="turn-context-json" rows={3} value={block.args} readOnly={busy || stale}
            aria-invalid={argsInvalid || undefined} aria-describedby={argsInvalid ? argsErrorId : undefined}
            onChange={(event) => change(rowIndex, index, { ...block, args: event.currentTarget.value })} />
        </Field>}
        {argsInvalid && <p className="turn-context-error" id={argsErrorId} role="alert">{t("turnContext.invalidArgs")}</p>}
        {block.kind === "final" && !block.excluded && !block.value.trim() && <p className="turn-context-error" id={`${titleId}-final-error`} role="alert">{t("turnContext.emptyText")}</p>}
        <Textarea rows={block.kind === "final" ? 5 : 3} className="selectable" aria-label={block.kind === "tool" ? t("turnContext.result") : label}
          aria-invalid={block.kind === "final" && !block.excluded && !block.value.trim() || undefined}
          aria-describedby={block.kind === "final" && !block.excluded && !block.value.trim() ? `${titleId}-final-error` : undefined}
          placeholder={hasOpaqueThinking(source, block) ? t("turnContext.opaque") : undefined}
          value={block.value} readOnly={busy || stale} onChange={(event) => change(rowIndex, index, { ...block, value: event.currentTarget.value })} />
        <div className="turn-context-original">
          <details>
            <summary>{t("turnContext.original")}</summary>
            <ContextValues source={source} block={original} />
          </details>
          <Button type="button" size="sm" variant="ghost" disabled={busy || stale} onClick={() => change(rowIndex, index, original)}>{t("turnContext.restoreBlock")}</Button>
        </div>
      </>}
    </li>;
  };

  return <form className="turn-context-editor" aria-labelledby={titleId} aria-busy={busy || undefined}
    onSubmit={(event) => { event.preventDefault(); void save(); }}
    onKeyDown={(event) => {
      if (event.key === "Escape" && !saving && inFlight.current !== "save" && !event.nativeEvent.isComposing) {
        event.preventDefault();
        cancel();
      }
    }}>
    <header className="turn-context-header">
      <h3 id={titleId}>{t("turnContext.edit")}</h3>
      <p>{t(page ? "turnContext.pageDescription" : "turnContext.description")}</p>
      <p>{t("turnContext.warning")}</p>
      {page ? <>
        <ContextDirectory page={page} pickerId={pickerId} disabled={!canNavigate} navigate={(selection) => void navigate(selection)} />
        {dirty && <p role="status">{t("turnContext.pageDirty")}</p>}
        {reading && <p role="status">{t("turnContext.pageLoading")}</p>}
      </> : <>
        <Checkbox label={t("turnContext.excludePreviousTurns")} aria-describedby={`${titleId}-previous-turns`}
          checked={excludePreviousTurns} disabled={saving} onChange={(event) => setExcludePreviousTurns(event.currentTarget.checked)} />
        <p id={`${titleId}-previous-turns`}>{t("turnContext.previousTurnsScope")}</p>
        {snapshot.isLatestTurn && <>
          <Checkbox label={t("turnContext.excludeHistoryThinking")} aria-describedby={`${titleId}-history-thinking`}
            checked={bulkExclude} disabled={saving} onChange={(event) => setExcludeHistoryThinking(event.currentTarget.checked)} />
          <p id={`${titleId}-history-thinking`}>{t("turnContext.historyThinkingScope")}</p>
        </>}
      </>}
      {!page?.oversized && <div className="turn-context-toolbar">
        <Button type="button" size="sm" variant="ghost" aria-pressed={preview} disabled={busy || (!preview && invalid)} onClick={() => {
          if (inFlight.current) return;
          setPreview(!preview);
          if (scroll.current) scroll.current.scrollTop = 0;
        }}>{t(page ? "turnContext.pagePreview" : "turnContext.preview")}</Button>
        {!page && <>
          <Button type="button" size="sm" variant="ghost" disabled={saving} onClick={() => shortcut("restore")}>{t("turnContext.restoreAll")}</Button>
          <Button type="button" size="sm" variant="ghost" disabled={saving} onClick={() => shortcut("thinking")}>{t("turnContext.excludeThinking")}</Button>
          <Button type="button" size="sm" variant="ghost" disabled={saving} onClick={() => shortcut("final")}>{t("turnContext.finalOnly")}</Button>
        </>}
      </div>}
      {!page?.oversized && <p className="turn-context-count" role="status">{t(page ? "turnContext.pageCount" : "turnContext.count", {
        included: included.length, omitted: blockList.length - included.length,
      })}</p>}
    </header>
    <div className="turn-context-scroll" ref={scroll}>
      {page?.oversized && <p role="status">{t("turnContext.pageOversized")}</p>}
      {preview && !included.length && <p>{t(page ? "turnContext.pageEmptyPreview" : "turnContext.emptyPreview")}</p>}
      {!page?.oversized && <ol className="turn-context-list">{preview ? included.map(renderBlock)
        : page ? blockList.map(renderBlock) : final && renderBlock(final)}</ol>}
      {!page && !preview && process.length > 0 && <>
        <Button type="button" size="sm" variant="ghost" className="turn-context-process" aria-expanded={processOpen}
          aria-controls={`${titleId}-process`} onClick={() => setProcessOpen(!processOpen)}>
          {processOpen ? <IconChevronDown size={13} /> : <IconChevronRight size={13} />}
          {t("turnContext.process", { count: process.length })}
        </Button>
        <ol id={`${titleId}-process`} hidden={!processOpen} className="turn-context-list">{processOpen && process.map(renderBlock)}</ol>
      </>}
    </div>
    <footer className="turn-context-footer">
      {error && <p className="turn-context-error" role="alert">{t(error)}</p>}
      {!editable && <p role="status">{t(page ? "turnContext.pageBusy" : "turnContext.busy")}</p>}
      <div className="turn-context-toolbar">
        <Button type="button" size="sm" variant="ghost" disabled={saving} onClick={() => {
          if (inFlight.current !== "save") cancel();
        }}>{t("common.cancel")}</Button>
        <Button type="submit" size="sm" variant="primary" disabled={!canSave}>{t(saving ? "common.saving" : "common.save")}</Button>
      </div>
    </footer>
  </form>;
}
