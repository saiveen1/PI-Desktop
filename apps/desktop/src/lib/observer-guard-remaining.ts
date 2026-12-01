import { OBSERVER_GUARD_LIMITS, type AgentStatus } from "@pi-desktop/shared";

/** Only the owning live turn can report its balance. Never infer it from chat text. */
export function observerGuardRemaining(sessionId: string | undefined, status: AgentStatus | undefined): number | undefined {
  if (!sessionId || !status?.isRunning || status.sessionId !== sessionId || !status.currentTurnId ||
    status.runDiagnostics?.turnId !== status.currentTurnId) return;
  const value = status.observerRemaining;
  return typeof value === "number" && Number.isInteger(value) && value >= 0 &&
    value <= OBSERVER_GUARD_LIMITS.maxContinuations.max ? value : undefined;
}
