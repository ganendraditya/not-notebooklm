"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { SidebarAction, sidebarActionListClassName } from "@/components/SidebarAction";
import { ArrowLeft, Database, HardDrive, KeyRound, Server, Sparkles } from "lucide-react";
import { useRouter } from "next/navigation";
import type { AdminConfig } from "@/types/admin";
import type { ConfigSection } from "@/lib/admin-config";
import { loadAdminConfig, type ConfigUpdate } from "@/lib/admin-api";
import { parseAdminPersistence } from "@/lib/admin-persistence";
import { useTranslation } from "@/lib/i18n";
import LLMTab from "./components/LLMTab";
import StorageTab from "./components/StorageTab";
import SecretsTab from "./components/SecretsTab";
import EmbeddingTab from "./components/EmbeddingTab";
import PersistenceNotice from "./components/PersistenceNotice";
import { AdminSelect, AdminDraftContext, DiscardDialog, type DraftState } from "./components/AdminForms";
import "./admin.css";

const SECTIONS = [
  { id: "llm", icon: Server, label: "admin.models", help: "admin.modelsHelp" },
  { id: "storage", icon: HardDrive, label: "admin.fileStorage", help: "admin.fileStorageHelp" },
  { id: "embedding", icon: Database, label: "admin.documentSearch", help: "admin.documentSearchHelp" },
  { id: "secrets", icon: KeyRound, label: "admin.configurationSource", help: "admin.configurationSourceHelp" },
] as const;
type SectionId = (typeof SECTIONS)[number]["id"];

export default function AdminPage() {
  const { t } = useTranslation();
  const router = useRouter();
  const backendUrl = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000";
  const [active, setActive] = useState<SectionId>("llm");
  const [config, setConfig] = useState<AdminConfig | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [guards, setGuards] = useState<Record<string, DraftState>>({});
  const [pendingNavigation, setPendingNavigation] = useState<(() => void) | null>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const configGeneration = useRef(0);
  const setGuard = useCallback((id: string, state: DraftState | null) => setGuards((previous) => {
    if (!state) { const next = { ...previous }; delete next[id]; return next; }
    if (previous[id]?.dirty === state.dirty && previous[id]?.busy === state.busy) return previous;
    return { ...previous, [id]: state };
  }), []);
  const dirty = Object.values(guards).some((guard) => guard.dirty);
  const busy = Object.values(guards).some((guard) => guard.busy);
  const section = SECTIONS.find((item) => item.id === active)!;
  const fetchConfig = useCallback(async () => {
    const generation = ++configGeneration.current;
    setError(false);
    try {
      const data = await loadAdminConfig(backendUrl);
      if (generation === configGeneration.current) setConfig(data);
    } catch { if (generation === configGeneration.current) setError(true); }
    finally { if (generation === configGeneration.current) setLoading(false); }
  }, [backendUrl]);
  const publishSection = <K extends ConfigSection>(section: K, update: ConfigUpdate<NonNullable<AdminConfig[K]>>) => {
    configGeneration.current += 1;
    setConfig((previous) => previous && { ...previous, [section]: update.config, ...(update.persistence ? { persistence: update.persistence } : {}) });
  };
  useEffect(() => { void fetchConfig(); }, [fetchConfig]);
  useEffect(() => {
    if (!dirty && !busy) return;
    const prevent = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", prevent);
    return () => window.removeEventListener("beforeunload", prevent);
  }, [dirty, busy]);
  const navigate = (action: () => void) => {
    if (busy) return;
    if (dirty) setPendingNavigation(() => action);
    else action();
  };
  const selectSection = (id: SectionId) => {
    if (id === active) return;
    navigate(() => { setActive(id); requestAnimationFrame(() => titleRef.current?.focus({ preventScroll: true })); });
  };
  const persistence = parseAdminPersistence(config?.persistence);

  return <AdminDraftContext.Provider value={setGuard}>
    <div className="admin-control min-h-screen bg-app-bg">
      <a className="admin-button admin-skip" href="#configuration-content">{t("admin.skipNavigation")}</a>
      <aside className="admin-rail">
        <div className="admin-rail-brand" aria-label="NotbookLM">
          <span className="flex items-center justify-center rounded-md bg-gradient-to-br from-blue-500 to-indigo-600 p-1 text-white shadow-sm">
            <Sparkles size={14} aria-hidden="true" />
          </span>
          <span className="text-sm font-semibold tracking-tight">NotbookLM</span>
        </div>
        <nav className={`admin-nav ${sidebarActionListClassName}`} aria-label={t("admin.navigation")}>
          {SECTIONS.map((item) => <SidebarAction type="button" key={item.id} active={active === item.id} aria-current={active === item.id ? "page" : undefined} onClick={() => selectSection(item.id)} disabled={busy}><item.icon size={16} aria-hidden="true" /><span>{t(item.label)}</span></SidebarAction>)}
        </nav>
      </aside>
      <header className="admin-header">
        <div className="admin-frame admin-header-content">
          <div className="admin-header-title"><span className="admin-brand-mark"><Sparkles size={14} aria-hidden="true" /></span>{t("admin.title")}</div>
          <Link className="admin-button admin-quiet admin-back-to-app" href="/" aria-disabled={busy} onClick={(event) => {
            if (event.ctrlKey || event.metaKey || event.shiftKey) return;
            if (dirty || busy) { event.preventDefault(); navigate(() => router.push("/")); }
          }}><ArrowLeft size={15} aria-hidden="true" />{t("admin.backToApp")}</Link>
        </div>
      </header>
      <div className="admin-frame admin-layout">
        <main id="configuration-content" className="admin-main">
          <div className="admin-mobile-nav"><label htmlFor="configuration-section">{t("admin.navigation")}</label><AdminSelect id="configuration-section" value={active} disabled={busy} onChange={(event) => selectSection(event.target.value as SectionId)}>{SECTIONS.map((item) => <option key={item.id} value={item.id}>{t(item.label)}</option>)}</AdminSelect></div>
          <div className="admin-page-heading"><h1 ref={titleRef} tabIndex={-1}>{t(section.label)}</h1><p>{t(section.help)}</p></div>
          {loading && <p role="status">{t("admin.loadingConfiguration")}</p>}
          {error && <div role="alert" className="admin-notice"><p>{t(config ? "admin.configRefreshFailed" : "admin.loadFailed")}</p><button className="admin-button" onClick={() => { if (!config) setLoading(true); void fetchConfig(); }}>{t("admin.retry")}</button></div>}
          {config && <>
            {persistence?.mode !== "local_env" && <PersistenceNotice persistence={persistence} />}
            {active === "llm" && <LLMTab config={config.llm} backendUrl={backendUrl} onSaved={(update) => publishSection("llm", update)} />}
            {active === "storage" && <StorageTab config={config.storage} backendUrl={backendUrl} onSaved={(update) => publishSection("storage", update)} />}
            {active === "embedding" && <EmbeddingTab config={config.embedding} rerankerConfig={config.reranker} backendUrl={backendUrl} onSaved={(update) => publishSection("embedding", update)} onRerankerSaved={(update) => publishSection("reranker", update)} />}
            {active === "secrets" && <SecretsTab config={config.secrets} persistence={persistence} />}
          </>}
        </main>
      </div>
      {pendingNavigation && <DiscardDialog onStay={() => setPendingNavigation(null)} onDiscard={() => { const action = pendingNavigation; setPendingNavigation(null); action(); }} />}
    </div>
  </AdminDraftContext.Provider>;
}
