import { Fragment } from "react";
import type { AdminConfig, AdminPersistence } from "@/types/admin";
import { SECRET_PROVIDER_LABELS } from "@/lib/admin-persistence";
import { useTranslation } from "@/lib/i18n";

export default function SecretsTab({ config, persistence }: { config: AdminConfig["secrets"]; persistence?: AdminPersistence }) {
  const { t } = useTranslation();
  const notReported = t("admin.notReported");
  const activeVault = persistence?.mode === "runtime" ? persistence.active_provider : null;
  const metadata = activeVault === "doppler" ? [
    { label: "admin.dopplerProject", value: config.doppler_project },
    { label: "admin.dopplerConfig", value: config.doppler_config },
  ] as const : activeVault === "infisical" ? [
    { label: "admin.infisicalProject", value: config.infisical_project_id },
    { label: "admin.infisicalEnvironment", value: config.infisical_env },
  ] as const : [];

  return <section className="admin-info-panel">
    <div className="admin-section-heading"><h2>{t("admin.activeConfiguration")}</h2></div>
    <dl className="admin-definition-list">
      <dt>{t("admin.activeProvider")}</dt><dd>{persistence ? SECRET_PROVIDER_LABELS[persistence.active_provider] : notReported}</dd>
      <dt>{t("admin.persistence")}</dt><dd>{persistence ? t(persistence.mode === "runtime" ? "admin.processOnly" : "admin.localEnvFile") : notReported}</dd>
      <dt>{t("admin.localEnvFile")}</dt><dd>{persistence ? t(persistence.has_local_env ? "admin.present" : "admin.notFound") : notReported}</dd>
      {metadata.filter(({ value }) => value?.trim()).map(({ label, value }) => (
        <Fragment key={label}><dt>{t(label)}</dt><dd>{value}</dd></Fragment>
      ))}
    </dl>
    <p className="admin-help admin-field-note">{t("admin.changeSourceHelp")}{" "}
      <a className="underline underline-offset-4" href="https://github.com/ganendraditya/not-notebooklm#secret-management">{t("admin.secretSetupGuide")}</a>
    </p>
  </section>;
}
