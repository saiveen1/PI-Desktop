import { useId, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import {
  CALL_TRACE_LIMITS,
  DEFAULT_CALL_TRACE_SETTINGS,
  type CallTraceSettings,
} from "@pi-desktop/shared";
import { Input, SettingsToggle } from "../../components/ui";
import { SettingsCard, SettingsRow } from "./primitives";

type NumberField = "maxEntryKiB" | "quotaMiB";
const numberFields: readonly NumberField[] = ["maxEntryKiB", "quotaMiB"];

export function CallTraceSettingsCard({ settings: value, save, disabled, statusContent }: {
  settings: CallTraceSettings;
  save: (patch: Partial<CallTraceSettings>) => Promise<void>;
  disabled: boolean;
  statusContent?: ReactNode;
}) {
  const { t } = useTranslation();
  const busy = useRef(false);
  const [pending, setPending] = useState<keyof CallTraceSettings>();
  const [failed, setFailed] = useState(false);

  const commit = async <K extends keyof CallTraceSettings>(key: K, next: CallTraceSettings[K]) => {
    if (busy.current || disabled) return false;
    busy.current = true;
    setPending(key);
    setFailed(false);
    try {
      // The other keys, especially the one-shot arm, belong to the latest Host state.
      await save({ [key]: next });
      return true;
    } catch {
      setFailed(true);
      return false;
    } finally {
      busy.current = false;
      setPending(undefined);
    }
  };

  return <SettingsCard title={t("callTrace.title")} caption={t("callTrace.privacy")}>
    <SettingsRow title={t("callTrace.enabled")} description={t("callTrace.enabledHint")}>
      <SettingsToggle checked={value.enabled} label={t("callTrace.enabled")}
        disabled={disabled || pending !== undefined} busy={pending === "enabled"}
        onChange={() => void commit("enabled", !value.enabled)} />
    </SettingsRow>
    <SettingsRow title={t("callTrace.rawNextTurn")} detail={t("callTrace.rawHint")}>
      <SettingsToggle checked={value.rawNextTurn} label={t("callTrace.rawNextTurn")}
        disabled={disabled || pending !== undefined || (!value.enabled && !value.rawNextTurn)} busy={pending === "rawNextTurn"}
        onChange={() => void commit("rawNextTurn", !value.rawNextTurn)} />
    </SettingsRow>
    <SettingsRow title={t("callTrace.allowReferencedInspection")} detail={t("callTrace.referencedInspectionHint")}>
      <SettingsToggle checked={value.allowReferencedInspection} label={t("callTrace.allowReferencedInspection")}
        disabled={disabled || pending !== undefined} busy={pending === "allowReferencedInspection"}
        onChange={() => void commit("allowReferencedInspection", !value.allowReferencedInspection)} />
    </SettingsRow>
    {numberFields.map(field => <TraceNumberRow key={`${field}:${value[field]}`} field={field} value={value[field]}
      disabled={disabled || pending !== undefined} save={next => commit(field, next)} />)}
    {pending !== undefined && <p className="settings-storage-message" role="status">{t("callTrace.saving")}</p>}
    {failed && <p className="settings-storage-message error" role="alert">{t("callTrace.saveFailed")}</p>}
    {pending === undefined && statusContent}
  </SettingsCard>;
}

function TraceNumberRow({ field, value, disabled, save }: {
  field: NumberField;
  value: number;
  disabled: boolean;
  save: (value: number) => Promise<boolean>;
}) {
  const { t, i18n } = useTranslation();
  const hintId = useId();
  const [draft, setDraft] = useState<string>();
  const [invalid, setInvalid] = useState(false);
  const { min, max } = CALL_TRACE_LIMITS[field];
  const number = new Intl.NumberFormat(i18n.language);
  const range = { min: number.format(min), max: number.format(max) };
  const title = t(`callTrace.${field}`);
  const commit = async () => {
    if (draft === undefined || disabled) return;
    const next = Number(draft);
    if (!draft.trim() || !Number.isInteger(next) || next < min || next > max) {
      setInvalid(true);
      return;
    }
    if (next === value || await save(next)) setDraft(undefined);
  };

  return <SettingsRow title={title} description={t("callTrace.limitHint", { ...range, initial: number.format(DEFAULT_CALL_TRACE_SETTINGS[field]) })}>
    <div className="settings-number-control">
      <Input type="number" inputMode="numeric" step={1} min={min} max={max} value={draft ?? String(value)}
        disabled={disabled} aria-label={title} aria-invalid={invalid || undefined} aria-describedby={invalid ? hintId : undefined}
        onChange={event => { setDraft(event.target.value); setInvalid(false); }}
        onBlur={() => void commit()}
        onKeyDown={event => {
          if (event.key === "Enter") {
            event.preventDefault();
            void commit();
          }
        }} />
      {invalid && <span id={hintId} className="settings-storage-message error" role="alert">{t("callTrace.invalidLimit", range)}</span>}
    </div>
  </SettingsRow>;
}
