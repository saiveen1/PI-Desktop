import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { resolveCallTraceSettings, type CallTraceSettings } from "@pi-desktop/shared";
import { Button } from "../../components/ui";
import { api } from "../../lib/api";
import { CallTraceSettingsCard } from "./CallTraceSettingsCard";
import { SettingsCard } from "./primitives";

// Keep the write fence across Info navigation; reopening must not read ahead of an in-flight edit.
let writeTail = Promise.resolve();

/** The one-shot arm can be consumed outside Settings, so do not use a cached settings snapshot. */
export function CallTraceSettingsSection() {
  const { t } = useTranslation();
  const [value, setValue] = useState<CallTraceSettings>();
  const [status, setStatus] = useState<"loading" | "failed" | "ready">("loading");
  const revision = useRef(0);
  const mounted = useRef(false);
  const refresh = useCallback(async () => {
    const request = ++revision.current;
    setStatus("loading");
    try {
      await writeTail;
      if (request !== revision.current) return;
      const settings = await api.getSettings();
      if (request === revision.current) {
        setValue(resolveCallTraceSettings(settings.callTrace));
        setStatus("ready");
      }
    } catch {
      if (request === revision.current) setStatus("failed");
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    const reload = () => void refresh();
    reload();
    window.addEventListener("focus", reload);
    const unsubscribe = api.onSettingsChanged(patch => {
      if (Object.hasOwn(patch, "callTrace")) reload();
    });
    return () => {
      mounted.current = false;
      revision.current++;
      unsubscribe();
      window.removeEventListener("focus", reload);
    };
  }, [refresh]);

  const save = async (callTrace: Partial<CallTraceSettings>) => {
    const operation = writeTail.then(() => api.setCallTraceSettings(callTrace));
    writeTail = operation.then(() => undefined, () => undefined);
    await operation;
    if (mounted.current) await refresh();
  };

  const statusContent = status === "loading" ? <p className="settings-storage-message" role="status">{t("common.loading")}</p>
    : status === "failed" ? <div className="settings-recovery">
      <span role="alert">{t("callTrace.settingsLoadFailed")}</span>
      <Button variant="secondary" onClick={() => void refresh()}>{t("errors.action.retry")}</Button>
    </div> : null;

  return value && status !== "failed" ? <CallTraceSettingsCard settings={value} disabled={status !== "ready"} save={save} statusContent={statusContent} />
    : <SettingsCard title={t("callTrace.title")} caption={t("callTrace.privacy")}>{statusContent}</SettingsCard>;
}
