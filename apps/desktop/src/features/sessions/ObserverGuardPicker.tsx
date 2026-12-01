import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { OBSERVER_GUARD_MODES, isObserverGuardSettings, resolveObserverGuardMode, type ObserverGuardMode } from "@pi-desktop/shared";
import { IconCheck, IconEye } from "../../components/icons";
import { AnchoredMenu } from "../../components/settings/AnchoredMenu";
import { Button, TooltipButton } from "../../components/ui";
import { observerModelLabel, observerSelection } from "../../lib/observer-guard-models";
import { observerContinuationProgress, observerDecisionKey, observerSummaryKey, visibleObserverAssessment } from "../../lib/observer-guard-presentation";
import { canRevokeRunningContinuation, supportsObserverGuard } from "../../lib/observer-guard-session";
import { observerGuardRemaining } from "../../lib/observer-guard-remaining";
import { useAppStore } from "../../stores/app-store";
import { ObserverSessionLimit } from "./ObserverSessionLimit";

export function ObserverGuardPicker({ sessionId }: { sessionId?: string }) {
  const { t } = useTranslation();
  const session = useAppStore(state => state.sessions.find(row => row.id === sessionId));
  const running = useAppStore(state => sessionId ? Boolean(state.runningSessions[sessionId]) : false);
  const pending = useAppStore(state => sessionId ? state.pendingPlans[sessionId]?.status === "pending" : false);
  const runtime = useAppStore(state => sessionId ? state.agentStatuses[sessionId] : undefined);
  const settings = useAppStore(state => state.settings);
  const providers = useAppStore(state => state.providers);
  const catalog = useAppStore(state => state.providerModels);
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  useEffect(() => setOpen(false), [sessionId]);
  if (session && !supportsObserverGuard(session)) return null;
  const mode = resolveObserverGuardMode(session?.observerMode);
  const selection = observerSelection(settings, providers, catalog);
  const ready = selection.available;
  const busy = running || pending;
  const canTurnOff = canRevokeRunningContinuation(mode, "off", running);
  const busyHintKey = canTurnOff ? "observerGuard.turnOffWhileRunning" : "observerGuard.busy";
  const diagnostics = runtime?.runDiagnostics;
  const assessment = running && runtime?.isRunning && diagnostics?.turnId === runtime.currentTurnId
    ? visibleObserverAssessment(diagnostics?.observer) : undefined;
  const progress = observerContinuationProgress(assessment);
  const statusKey = mode === "off" ? "observerGuard.off" : assessment ? observerSummaryKey(assessment)
    : running ? "observerGuard.waiting" : mode === "guard" && !ready ? "observerGuard.unavailable" : "observerGuard.ready";
  const remaining = observerGuardRemaining(sessionId, runtime);
  const limit = session?.observerMaxContinuations ?? selection.value.maxContinuations;
  let detail = "";
  if (mode !== "off") {
    if (running && remaining !== undefined) detail = t("observerGuard.remaining", { remaining });
    else if (running || statusKey === "observerGuard.unavailable") detail = t(statusKey);
    else detail = t("observerGuard.nextAllowance", { limit });
  }
  const label = [...new Set([t("observerGuard.title"), t(`observerGuard.${mode}`), t(statusKey), detail].filter(Boolean))].join(" · ");
  const hint = !session ? t("observerGuard.draft") : `${label}${busy ? `. ${t(busyHintKey)}` : ""}`;
  const actualModel = assessment?.modelKey ? observerModelLabel(assessment.modelKey, providers) : undefined;
  const configure = async (change: { observerMode: ObserverGuardMode } | { observerMaxContinuations: number | null }) => {
    const state = useAppStore.getState();
    const target = state.sessions.find(row => row.id === sessionId);
    if (!target || saving || !supportsObserverGuard(target)) return;
    const runningNow = Boolean(state.runningSessions[target.id]);
    const busyNow = runningNow || state.pendingPlans[target.id]?.status === "pending";
    if ("observerMode" in change) {
      const next = change.observerMode;
      if (busyNow && !canRevokeRunningContinuation(target.observerMode, next, runningNow)) return;
      if (next === "guard" && !observerSelection(state.settings, state.providers, state.providerModels).available) return;
      if (next === "off") setOpen(false);
    } else if (busyNow || resolveObserverGuardMode(target.observerMode) === "off" ||
      (change.observerMaxContinuations !== null && !isObserverGuardSettings({ maxContinuations: change.observerMaxContinuations }))) return;
    setSaving(true);
    try {
      await state.configureActiveSession({ mode: target.mode, ...change }, target.id);
    } catch {
      state.showToast(t("observerGuard.saveFailed"), { variant: "error" });
    } finally { setSaving(false); }
  };
  return <AnchoredMenu className="composer-mode" open={open && Boolean(session)} onClose={() => setOpen(false)}
    menuClassName="composer-mode-menu composer-observer-menu" label={t("observerGuard.title")} role="dialog" align="start" side="top"
    trigger={ref => <TooltipButton ref={ref} type="button" className={`icon-btn mode-chip composer-mode-chip ${mode !== "off" ? "active composer-observer-count" : ""}`}
      tooltip={hint} ariaLabel={hint} aria-haspopup="dialog" aria-expanded={open && Boolean(session)} disabled={!session || saving}
      onClick={() => setOpen(current => !current)}><IconEye size={15} aria-hidden /><span className="composer-mode-chip-label text-sm">{t(`observerGuard.${mode}`)}{detail && ` · ${detail}`}</span></TooltipButton>}>
    {OBSERVER_GUARD_MODES.map(candidate => <Button key={candidate} variant="ghost" type="button"
      aria-pressed={mode === candidate} disabled={!session || saving || (busy && !(canTurnOff && candidate === "off")) || (candidate === "guard" && !ready)}
      className={`composer-plus-item ${mode === candidate ? "active" : ""}`} onClick={() => configure({ observerMode: candidate })}>
      <span className="flex-1 text-left">{t(`observerGuard.${candidate}`)}</span>{mode === candidate ? <IconCheck size={13} /> : null}
    </Button>)}
    {mode !== "off" && session && <ObserverSessionLimit key={`${session.id}:${session.observerMaxContinuations}:${selection.value.maxContinuations}`}
      override={session.observerMaxContinuations} inherited={selection.value.maxContinuations} disabled={saving || busy}
      save={observerMaxContinuations => configure({ observerMaxContinuations })} />}
    <p className="session-delegation-hint" role="status">{t(statusKey)}</p>
    {busy ? <p className="session-delegation-hint">{t(busyHintKey)}</p> : null}
    {assessment ? <p className="session-delegation-hint">{t(observerDecisionKey(assessment))}</p> : null}
    {progress ? <p className="session-delegation-hint">{t("observerGuard.continuationProgress", progress)}</p> : null}
    {mode !== "endless" ? <p className="session-delegation-hint">{t(actualModel ? "observerGuard.model" : "observerGuard.configuredModel")}: {actualModel ?? selection.selected?.label ?? (selection.value.modelId || t("observerGuard.noModel"))}</p> : null}
    {mode !== "guard" ? <p className="session-delegation-hint">{t("observerGuard.endlessHint")}</p> : null}
    {mode !== "endless" ? <p className="session-delegation-hint">{t("observerGuard.guardHint")}</p> : null}
    {mode !== "endless" && <p className="session-delegation-hint">{t("observerGuard.privacy")}</p>}
    <Button variant="ghost" type="button" className="composer-plus-item" onClick={() => { setOpen(false); useAppStore.getState().setSettingsTab("behavior"); }}>{t("observerGuard.configure")}</Button>
  </AnchoredMenu>;
}
