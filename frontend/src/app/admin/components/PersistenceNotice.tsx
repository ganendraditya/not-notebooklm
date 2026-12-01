import type { AdminPersistence } from "@/types/admin";
import { SECRET_PROVIDER_LABELS } from "@/lib/admin-persistence";
import { useTranslation } from "@/lib/i18n";

export default function PersistenceNotice({ persistence }: { persistence?: AdminPersistence }) {
  const { t } = useTranslation();
  if (persistence?.mode === "local_env") return null;

  return <section aria-label={t("admin.persistence")} className="admin-persistence admin-persistence-warning">
    <h2>{persistence ? t("admin.runtimeSession", { provider: SECRET_PROVIDER_LABELS[persistence.active_provider] }) : t("admin.persistenceUnavailable")}</h2>
    <p>{t(persistence ? "admin.runtimeHelp" : "admin.persistenceUnavailableHelp")}</p>
    {persistence?.has_local_env && <div role="note" aria-label={t("admin.localCredentialsNotice")}>
      <h3>{t("admin.localFilePresent")}</h3><p>{t("admin.localFileWarning")}</p>
    </div>}
  </section>;
}
