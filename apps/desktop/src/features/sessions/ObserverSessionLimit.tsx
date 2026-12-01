import { useState } from "react";
import { useTranslation } from "react-i18next";
import { OBSERVER_GUARD_LIMITS, isObserverGuardSettings } from "@pi-desktop/shared";
import { Button, Input } from "../../components/ui";

export function ObserverSessionLimit({ override, inherited, disabled, save }: {
  override?: number | null; inherited: number; disabled: boolean; save: (limit: number | null) => void;
}) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState(String(override ?? inherited));
  const limit = Number(draft);
  const valid = draft.trim() !== "" && isObserverGuardSettings({ maxContinuations: limit });
  const canSave = !disabled && valid && limit !== override;
  const label = t("observerGuard.sessionLimit");
  const range = OBSERVER_GUARD_LIMITS.maxContinuations;
  return <div className="composer-observer-limit">
    <label className="flex items-center justify-between gap-2 text-sm">
      {label}<Input type="number" step={1} {...range} value={draft} disabled={disabled} aria-invalid={!valid}
        onChange={event => setDraft(event.target.value)}
        onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); if (canSave) save(limit); } }} />
    </label>
    {!valid && <p role="alert" className="session-delegation-hint">{t("observerGuard.range", range)}</p>}
    <div className="flex items-center justify-between gap-2">
      <Button type="button" variant="ghost" disabled={disabled || override == null} onClick={() => save(null)}>{t("observerGuard.globalLimit", { limit: inherited })}</Button>
      <Button type="button" variant="secondary" disabled={!canSave} onClick={() => { if (canSave) save(limit); }}>{t("common.save")}</Button>
    </div>
  </div>;
}
