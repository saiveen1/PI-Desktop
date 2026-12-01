import { useTranslation } from "react-i18next";
import { delegationRunPolicyFields, delegationRunPolicySnapshot } from "../../lib/subagent-run-policy";

export function SubagentRunPolicySummary({ payload }: { payload: unknown }) {
  const { t } = useTranslation();
  const policy = delegationRunPolicySnapshot(payload);
  if (!policy) return null;
  const title = t("settings.delegationRunSnapshot");
  return <details className="subagent-task-report">
    <summary>{title}</summary>
    <section className="p-4 text-xs text-text-secondary" aria-label={title}>
      <dl className="space-y-1">
        {delegationRunPolicyFields.map(({ key, label, unit }) => (
          <div key={key} className="flex flex-wrap justify-between gap-x-4">
            <dt>{t(label)}</dt>
            <dd>{policy[key] === 0 ? t("settings.delegationRunUnlimited") : policy[key] + " " + t(unit)}</dd>
          </div>
        ))}
        {policy.reportRecoveryAttempts !== undefined ? <div className="flex flex-wrap justify-between gap-x-4">
          <dt>{t("settings.delegationRunReportRecovery")}</dt>
          <dd>{t(policy.reportRecoveryAttempts === 1 ? "settings.delegationRunReportRecoveryOnce" : "settings.delegationRunReportRecoveryOff")}</dd>
        </div> : null}
      </dl>
    </section>
  </details>;
}
