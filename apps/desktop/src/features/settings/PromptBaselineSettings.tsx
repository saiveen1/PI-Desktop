import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { isPromptBaseline, PROMPT_BASELINE_SECTIONS, type PromptBaseline } from "@pi-desktop/shared";
import { Button, Field, Textarea } from "../../components/ui";
import { SettingsMenuSelect } from "../../components/settings/SettingsMenuSelect";
import { useAppStore } from "../../stores/app-store";
import { SettingsCard } from "./primitives";
import { settingsWriter } from "./save-settings";
import "./prompt-baseline.css";

const emptyBaseline: PromptBaseline = { version: 1, overrides: {} };
const replacementId = "__whole_replacement__";

export function PromptBaselineSettings() {
  const { t } = useTranslation();
  const sectionLabel = (id: string) => t(`promptBaseline.sections.${id}.label`, { defaultValue: id.replace(/-/g, " ").replace(/^./, (letter) => letter.toUpperCase()) });
  const sectionCondition = (item: { id: string; condition: string }) => t(`promptBaseline.sections.${item.id}.condition`, { defaultValue: item.condition });
  const settings = useAppStore((state) => state.settings);
  const current = settings?.promptBaseline ?? emptyBaseline;
  const [selected, setSelected] = useState<string>(PROMPT_BASELINE_SECTIONS[0]?.id ?? replacementId);
  const [draft, setDraft] = useState<string | null>(null);
  const [original, setOriginal] = useState<PromptBaseline | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [saved, setSaved] = useState(false);
  const [overviewOpen, setOverviewOpen] = useState(false);
  const writing = useRef(false);
  const section = PROMPT_BASELINE_SECTIONS.find((item) => item.id === selected);
  const replacement = selected === replacementId;
  const baselineValue = replacement ? current.replacement : current.overrides[selected];
  const displayed = draft ?? baselineValue ?? section?.text ?? "";
  const dirty = draft !== null;
  const placeholders = [...new Set(section?.text.match(/\{\{[A-Za-z][A-Za-z0-9._-]*\}\}/g) ?? [])];
  const choose = (value: string) => { setSelected(value); setSaved(false); setFailed(false); };
  const change = (value: string) => {
    if (!dirty) setOriginal(structuredClone(current));
    setDraft(value);
    setSaved(false);
    setFailed(false);
  };
  const cancel = () => { setDraft(null); setOriginal(null); setFailed(false); setSaved(false); };
  const persist = async (reset: boolean) => {
    if (writing.current || !settings) return;
    const expected = original ?? structuredClone(current);
    const next: PromptBaseline = { ...expected, overrides: { ...expected.overrides } };
    if (replacement) {
      if (reset) delete next.replacement;
      else next.replacement = displayed;
    } else if (reset) delete next.overrides[selected];
    else next.overrides[selected] = displayed;
    if (!isPromptBaseline(next)) { setFailed(true); return; }
    writing.current = true;
    setBusy(true);
    setFailed(false);
    try {
      await settingsWriter.promptBaseline((latest) => {
        const before = replacement ? expected.replacement : expected.overrides[selected];
        const now = replacement ? latest.replacement : latest.overrides[selected];
        if (before !== now) throw new Error("Prompt baseline changed while editing");
        const merged: PromptBaseline = { ...latest, overrides: { ...latest.overrides } };
        if (replacement) {
          if (reset) delete merged.replacement;
          else merged.replacement = displayed;
        } else if (reset) delete merged.overrides[selected];
        else merged.overrides[selected] = displayed;
        if (!isPromptBaseline(merged)) throw new Error("Prompt baseline is invalid");
        return merged;
      });
      setDraft(null);
      setOriginal(null);
      setSaved(true);
    } catch {
      setFailed(true);
    } finally {
      writing.current = false;
      setBusy(false);
    }
  };
  return (
    <SettingsCard title={t("promptBaseline.title")} caption={t("promptBaseline.caption")} description={t("promptBaseline.help")}>
      <div className="settings-form-grid">
        <Button variant="secondary" aria-expanded={overviewOpen} onClick={() => setOverviewOpen(!overviewOpen)}>{t("promptBaseline.overview")}</Button>
        {overviewOpen ? <div>
          <p className="text-sm text-text-secondary">{t("promptBaseline.overviewHelp")}</p>
          <pre className="prompt-baseline-overview selectable" tabIndex={0}>{[
            current.replacement === undefined ? t("promptBaseline.replacementInactive") : `${t("promptBaseline.replacementActive")}\n${current.replacement}`,
            ...PROMPT_BASELINE_SECTIONS.map((item) => {
              const value = current.overrides[item.id];
              const status = value === "" ? t("promptBaseline.overviewBlank") : value === undefined ? t("promptBaseline.overviewDefault") : t("promptBaseline.overviewCustom");
              const masking = current.replacement !== undefined ? ` — ${t("promptBaseline.overviewMasked")}` : "";
              return `${sectionLabel(item.id)} — ${status}${masking}\n${t("promptBaseline.condition", { condition: sectionCondition(item) })}\n${value ?? item.text}`;
            }),
          ].join("\n\n")}</pre>
        </div> : null}
      <div className="prompt-baseline-workbench">
        <nav className="prompt-baseline-index" aria-label={t("promptBaseline.select")}>
          {(["base", "fragment", "context", "mode", "event", "delegate"] as const).map((group) => (
            <div key={group}>
              <h4 className="prompt-baseline-group text-sm text-text-secondary">{t(`promptBaseline.${group}`)}</h4>
              {PROMPT_BASELINE_SECTIONS.filter((item) => item.placement === group).map((item) => (
                <Button key={item.id} variant={selected === item.id ? "secondary" : "ghost"} aria-pressed={selected === item.id}
                  disabled={busy || dirty || !settings} onClick={() => choose(item.id)}>{sectionLabel(item.id)}</Button>
              ))}
            </div>
          ))}
          <Button variant={replacement ? "secondary" : "ghost"} aria-pressed={replacement} disabled={busy || dirty || !settings}
            onClick={() => choose(replacementId)}>{t("promptBaseline.replacement")}</Button>
        </nav>
        <div className="settings-form-grid prompt-baseline-editor">
        <div className="prompt-baseline-mobile"><SettingsMenuSelect label={t("promptBaseline.select")} value={selected} disabled={busy || dirty || !settings} fullWidth
          options={[
            ...PROMPT_BASELINE_SECTIONS.map((item) => ({ id: item.id, label: sectionLabel(item.id) })),
            { id: replacementId, label: t("promptBaseline.replacement") },
          ]}
          onChange={choose} /></div>
        {replacement ? <p className="text-sm text-text-secondary">{t("promptBaseline.replacementHelp")}</p> : (
          <p className="text-sm text-text-secondary">{t("promptBaseline.sectionHelp")}</p>
        )}
        {!replacement && current.replacement !== undefined ? <p className="text-sm text-text-secondary">{t("promptBaseline.masked")}</p> : null}
        {section?.condition ? <p className="text-sm text-text-secondary">{t("promptBaseline.condition", { condition: sectionCondition(section) })}</p> : null}
        {placeholders.length ? <p className="text-sm text-text-secondary">{t("promptBaseline.variables", { variables: placeholders.join(", ") })}</p> : null}
        <Field label={replacement ? t("promptBaseline.replacement") : section ? sectionLabel(section.id) : t("promptBaseline.editor")}>
          <Textarea value={displayed} rows={10} disabled={busy || !settings} onChange={(event) => change(event.target.value)} spellCheck={false} />
        </Field>
        <p className="text-sm text-text-secondary">{baselineValue === undefined ? t("promptBaseline.defaultState") : baselineValue === "" ? t("promptBaseline.blankState") : t("promptBaseline.customState")}</p>
        {section && baselineValue !== undefined ? <details key={section.id}>
          <summary>{t("promptBaseline.original")}</summary>
          <pre className="prompt-baseline-overview selectable" tabIndex={0}>{section.text}</pre>
        </details> : null}
        {failed ? <p role="alert" className="text-sm text-text-secondary">{t("promptBaseline.failed")}</p> : null}
        {saved ? <p role="status" className="text-sm text-text-secondary">{t("promptBaseline.saved")}</p> : null}
        <div className="flex flex-wrap gap-2">
          <Button variant="secondary" disabled={busy || !settings || (!dirty && baselineValue === undefined)} onClick={() => persist(true)}>{t("promptBaseline.reset")}</Button>
          <Button variant="secondary" disabled={busy || !settings} onClick={() => change("")}>{t("promptBaseline.blank")}</Button>
          {dirty ? <Button variant="secondary" disabled={busy} onClick={cancel}>{t("common.cancel")}</Button> : null}
          <Button variant="primary" disabled={busy || !settings || !dirty} onClick={() => persist(false)}>{busy ? t("settings.saving") : t("common.save")}</Button>
        </div>
        </div>
      </div>
      </div>
    </SettingsCard>
  );
}
