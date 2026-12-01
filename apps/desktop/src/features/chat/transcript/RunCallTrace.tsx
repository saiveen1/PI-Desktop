import { useEffect, useId, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatAnswerTraceLink, type CallTraceEntry, type CallTraceTarget } from "@pi-desktop/shared";
import { IconChevronRight } from "../../../components/icons";
import { Button } from "../../../components/ui";
import { api } from "../../../lib/api";
import { CopyButton } from "./shared";
import { readSentInstructions } from "./sent-instructions";

export type RunCallTraceTarget = CallTraceTarget & { remote?: boolean; answerMessageId?: string };

type Load<T> = { status: "loading" } | { status: "failed" } | { status: "ready"; value: T };

export function RunCallTrace({ sessionId, turnId, remote, answerMessageId }: RunCallTraceTarget) {
  const unsupported = remote || sessionId.startsWith("remote:");
  const { t } = useTranslation();
  const headingId = useId();
  const [list, setList] = useState<Load<CallTraceEntry[]>>({ status: "loading" });
  const [revision, retry] = useState(0);

  useEffect(() => {
    if (unsupported) return;
    let current = true;
    void (async () => {
      try {
        const { entries } = await api.listCallTrace({ sessionId, turnId });
        if (current) setList({ status: "ready", value: entries });
      } catch {
        if (current) setList({ status: "failed" });
      }
    })();
    return () => { current = false; };
  }, [unsupported, revision, sessionId, turnId]);

  return (
    <section className="run-call-trace" aria-labelledby={headingId}>
      <strong id={headingId}>{t("callTrace.title")}</strong>
      {!unsupported && answerMessageId && <CopyButton withLabel
        text={formatAnswerTraceLink(sessionId, answerMessageId)} label={t("callTrace.copyDiagnosticReference")} />}
      {unsupported ? <p className="run-status-note">{t("callTrace.remote")}</p>
        : list.status === "loading" ? <p className="run-status-note" role="status">{t("callTrace.listLoading")}</p>
        : list.status === "failed" ? <TraceFailure message={t("callTrace.listFailed")} retry={() => {
          setList({ status: "loading" });
          retry(value => value + 1);
        }} />
        : list.value.length === 0 ? <>
          <p className="run-status-note">{t("callTrace.empty")}</p>
          <p className="run-status-note">{t("callTrace.instructions.noCapture")}</p>
        </>
        : <>
          <p className="run-status-note">{t("callTrace.instructions.find")}</p>
          <TraceDirectory sessionId={sessionId} turnId={turnId} entries={list.value} />
        </>}
    </section>
  );
}

function TraceDirectory({ entries, ...target }: CallTraceTarget & { entries: CallTraceEntry[] }) {
  const { t, i18n } = useTranslation();
  const [open, setOpen] = useState<number>();
  const groups = useMemo(() => {
    const byAttempt = new Map<number, CallTraceEntry[]>();
    for (const entry of entries) {
      const group = byAttempt.get(entry.attempt);
      if (group) group.push(entry);
      else byAttempt.set(entry.attempt, [entry]);
    }
    return [...byAttempt];
  }, [entries]);
  const time = new Intl.DateTimeFormat(i18n.language, { timeStyle: "medium" });
  return <ul className="run-call-trace-list">{groups.map(([attempt, rows]) => <li key={attempt}>
    <Button variant="ghost" className="run-call-trace-entry" data-trace-attempt={attempt} aria-expanded={open === attempt}
      onClick={() => setOpen(open === attempt ? undefined : attempt)}>
      <span><IconChevronRight size={12} aria-hidden />{attempt ? t("callTrace.attempt", { attempt }) : t("callTrace.unassigned")}</span>
      <small>{rows.some(e => e.kind === "error") && `${t("callTrace.kind.error")} · `}{time.format(rows[0].at)} · {t("callTrace.records", { total: rows.length })}</small>
    </Button>
    {open === attempt && <AttemptEntries {...target} entries={rows} time={time} />}
  </li>)}</ul>;
}

function AttemptEntries({ entries, time, ...target }: CallTraceTarget & { entries: CallTraceEntry[]; time: Intl.DateTimeFormat }) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState<{ id: string; view: "instructions" | "raw" }>();
  const [batch, setBatch] = useState<string>();
  const requests = entries.filter(entry => entry.kind === "request");
  const requestNumber = new Map(requests.map((entry, index) => [entry.id, index + 1]));
  const bodyId = useId();
  const runs = useMemo(() => {
    const result: CallTraceEntry[][] = [];
    for (const entry of entries) {
      const last = result.at(-1);
      if (entry.kind === "response" && last?.[0].kind === "response") last.push(entry);
      else result.push([entry]);
    }
    return result;
  }, [entries]);
  const row = (entry: CallTraceEntry, index?: number) => {
    const open = expanded?.id === entry.id ? expanded.view : undefined;
    const toggle = (view: "instructions" | "raw") => setExpanded(open === view ? undefined : { id: entry.id, view });
    const readable = entry.state === "complete" || entry.state === "truncated";
    const label = t(`callTrace.kind.${entry.kind}`) + (index === undefined ? "" : ` ${index + 1}`);
    const detail = t("callTrace.entry", { time: time.format(entry.at), format: t(`callTrace.format.${entry.format}`), state: t(`callTrace.state.${entry.state}`) });
    return <li key={entry.id}>
      {entry.kind === "request" && <Button variant="ghost" className="run-call-trace-entry run-call-trace-instructions"
        aria-expanded={open === "instructions"} aria-controls={open === "instructions" ? bodyId : undefined}
        onClick={() => toggle("instructions")}>
        <span><IconChevronRight size={12} aria-hidden />{requests.length > 1
          ? t("callTrace.instructions.request", { number: requestNumber.get(entry.id) })
          : t("callTrace.instructions.title")}</span>
      </Button>}
      {open === "instructions" && <div id={bodyId} className="run-call-trace-instruction-view">
        {readable ? <TraceBody {...target} entry={entry} instructions />
          : <p className="run-status-note">{t(`callTrace.instructions.${entry.state}`)}</p>}
      </div>}
      {readable ? <Button variant="ghost" className="run-call-trace-entry" data-trace-entry={entry.id} aria-expanded={open === "raw"}
        onClick={() => toggle("raw")}>
        <span><IconChevronRight size={12} aria-hidden />{label}</span><small>{detail}</small>
      </Button> : <span className="run-call-trace-entry"><span>{label}</span><small>{detail}</small></span>}
      {open === "raw" && <TraceBody {...target} entry={entry} />}
    </li>;
  };
  return <>
    {requests.length === 0 && entries[0]?.attempt !== 0 && <p className="run-status-note">{t("callTrace.instructions.noRequest")}</p>}
    <ul className="run-call-trace-list">{runs.map(run => {
      const first = run[0];
      if (run.length === 1) return row(first);
      const open = batch === first.id;
      return <li key={first.id}>
        <Button variant="ghost" className="run-call-trace-entry" data-trace-responses aria-expanded={open}
          onClick={() => { setBatch(open ? undefined : first.id); setExpanded(undefined); }}>
          <span><IconChevronRight size={12} aria-hidden />{t("callTrace.kind.response")}</span><small>{t("callTrace.records", { total: run.length })}</small>
        </Button>
        {open && <ul className="run-call-trace-list">{run.map(row)}</ul>}
      </li>;
    })}</ul>
  </>;
}

function TraceBody({ sessionId, turnId, entry: { id, format }, instructions = false }: CallTraceTarget & {
  entry: Pick<CallTraceEntry, "id" | "format">; instructions?: boolean;
}) {
  const { t } = useTranslation();
  const [body, setBody] = useState<Load<Awaited<ReturnType<typeof api.readCallTrace>>>>({ status: "loading" });
  const [revision, retry] = useState(0);
  useEffect(() => {
    let current = true;
    void (async () => {
      try {
        const result = await api.readCallTrace({ sessionId, turnId, id });
        if (current) setBody({ status: "ready", value: result });
      } catch {
        if (current) setBody({ status: "failed" });
      }
    })();
    return () => { current = false; };
  }, [id, revision, sessionId, turnId]);

  if (body.status === "loading") return <p className="run-status-note" role="status">{t("callTrace.bodyLoading")}</p>;
  if (body.status === "failed") return <TraceFailure message={t("callTrace.bodyFailed")} retry={() => {
    setBody({ status: "loading" });
    retry(value => value + 1);
  }} />;
  if (instructions) return <SentInstructions format={format} result={body.value} />;
  const { body: text, state } = body.value;
  return <>
    {state !== "complete" && <p className="run-status-note">{t(`callTrace.state.${state}`)}</p>}
    {(state === "complete" || state === "truncated") && (text !== null
      ? <TraceText text={text} canFormat={state === "complete" && format === "json"} />
      : <p className="run-status-note">{t("callTrace.noBody")}</p>)}
  </>;
}

function SentInstructions({ format, result }: {
  format: CallTraceEntry["format"]; result: Awaited<ReturnType<typeof api.readCallTrace>>;
}) {
  const { t } = useTranslation();
  const view = useMemo(() => readSentInstructions(format, result), [format, result]);
  return <>
    {view.source && <p className="run-status-note">{t(view.source === "http-body"
      ? "callTrace.instructions.http" : "callTrace.instructions.adapter")}</p>}
    {view.relay && <p className="run-status-note">{t("callTrace.instructions.relay")}</p>}
    {view.state !== "available" && <p className="run-status-note">{t(`callTrace.instructions.${view.state}`)}</p>}
    {(view.instructions.length > 0 || view.tools.length > 0) && <p className="run-status-note">
      {t(view.redacted ? "callTrace.instructions.redacted" : "callTrace.instructions.privacy")}
    </p>}
    {view.instructions.length > 0 && <ol className="run-call-trace-instruction-parts">
      {view.instructions.map(({ path, text, sectionKey, matches }) => <li key={JSON.stringify([path, sectionKey])}>
        <div className="run-call-trace-instruction-source">
          <code>{path}</code>
          {sectionKey !== undefined && <span>{t("callTrace.instructions.section")} <code>{sectionKey}</code></span>}
        </div>
        {matches ? <ul className="run-call-trace-instruction-matches">
          {matches.map(({ scope, keys }) => <li key={JSON.stringify([scope, keys])}>
            {t(`callTrace.instructions.match.${scope}`)} <code>{keys.join(" · ")}</code>
          </li>)}
        </ul> : sectionKey === undefined && <small className="run-call-trace-instruction-source">{t("callTrace.instructions.originUnknown")}</small>}
        {text === null ? <p className="run-status-note">{t("callTrace.instructions.removedSection")}</p>
          : <pre className="run-call-trace-body" tabIndex={0} aria-label={t("callTrace.instructions.part", { field: sectionKey ?? path })}>{text}</pre>}
      </li>)}
    </ol>}
    {view.tools.length > 0 && <div className="run-call-trace-instruction-tools">
      <strong>{t("callTrace.instructions.tools")}</strong>
      <ul>
        {view.tools.map(({ path, name, removed }) => <li key={path}>
          <code>{name}</code>{removed && <span> · {t("callTrace.instructions.removedTool")}</span>}
        </li>)}
      </ul>
    </div>}
  </>;
}

function TraceText({ text, canFormat }: { text: string; canFormat: boolean }) {
  const { t } = useTranslation();
  const [source, setSource] = useState(false);
  const formatted = useMemo(() => canFormat ? formatCompleteJson(text) : text, [canFormat, text]);
  return <>
    {formatted !== text && <Button variant="ghost" aria-pressed={source} onClick={() => setSource(value => !value)}>
      {t("callTrace.showSource")}
    </Button>}
    {text === "" && <p className="run-status-note">{t("callTrace.noBody")}</p>}
    <pre className="run-call-trace-body" tabIndex={0}>{source ? text : formatted}</pre>
  </>;
}

/** Keep main-thread parsing and indentation bounded; the exact recorded text is always available. */
function formatCompleteJson(text: string): string {
  if (text.length > 32 * 1024 || text.length === 0) return text;
  let depth = 0;
  let quoted = false;
  let escaped = false;
  for (const char of text) {
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === "{" || char === "[") {
      if (++depth > 16) return text;
    } else if (char === "}" || char === "]") {
      if (--depth < 0) return text;
    }
  }
  try {
    return JSON.stringify(JSON.parse(text), null, 2) ?? text;
  } catch {
    return text;
  }
}

function TraceFailure({ message, retry }: { message: string; retry: () => void }) {
  const { t } = useTranslation();
  return <div>
    <p className="run-status-error" role="alert">{message}</p>
    <Button variant="secondary" onClick={retry}>{t("errors.action.retry")}</Button>
  </div>;
}
