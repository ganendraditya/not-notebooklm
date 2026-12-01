"use client";

import React, { useState, useMemo } from "react";
import { Popover } from "@base-ui/react/popover";
import { ChevronDown } from "lucide-react";
import { useChatStore, WorkspaceModel } from "@/stores/chatStore";
import { useTranslation } from "@/lib/i18n";
import { useModelPreferences } from "@/hooks/chat/useModelPreferences";
import { ModelPickerPanel } from "./ModelPickerPanel";
import { findBoundChatModel, resolveNewChatModel } from "@/lib/workspace-models";

interface ModelSwitcherProps {
  backendUrl: string;
  activeChatId: string | null;
}

export function ModelSwitcher({
  backendUrl,
  activeChatId,
}: ModelSwitcherProps) {
  const { t } = useTranslation();
  const [isOpen, setIsOpen] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [selectionError, setSelectionError] = useState<string | null>(null);
  const { favorites, recent, toggleFavorite, recordRecent } = useModelPreferences();

  const availableModels = useChatStore((state) => state.availableModels);
  const modelCatalogStatus = useChatStore((state) => state.modelCatalogStatus);
  const lastSelectedModelKey = useChatStore((state) => state.lastSelectedModelKey);
  const sessions = useChatStore((state) => state.sessions);
  const pendingNewChatModel = useChatStore((state) => state.pendingNewChatModel);
  const updateSessionModel = useChatStore((state) => state.updateSessionModel);
  const setPendingNewChatModel = useChatStore((state) => state.setPendingNewChatModel);

  // Determine currently active model for this session
  const currentSession = useMemo(() => {
    if (!activeChatId) return null;
    return sessions.find((s) => s.id === activeChatId) || null;
  }, [activeChatId, sessions]);
  const newChatModel = useMemo(() => resolveNewChatModel(availableModels, lastSelectedModelKey || recent[0], pendingNewChatModel), [availableModels, lastSelectedModelKey, recent, pendingNewChatModel]);

  const activeModel = useMemo<WorkspaceModel>(() => {
    if (currentSession?.model) {
      const bound = findBoundChatModel(availableModels, currentSession);
      if (bound) return bound;
      if (modelCatalogStatus === "ready") {
        const replacement = resolveNewChatModel(availableModels, lastSelectedModelKey || recent[0]);
        if (replacement) return replacement;
      } else {
        const profileId = currentSession.profile_id || "";
        return { id: currentSession.model, name: currentSession.model, profile_id: profileId, profile_name: profileId };
      }
    } else {
      const model = activeChatId ? availableModels.find((item) => item.is_default) || availableModels[0] : newChatModel;
      if (model) return model;
    }
    return { id: "", name: "", profile_id: "", profile_name: "" };
  }, [currentSession, availableModels, modelCatalogStatus, lastSelectedModelKey, recent, activeChatId, newChatModel]);

  const handleSelectModel = async (m: WorkspaceModel) => {
    if (isSaving) return;
    setSelectionError(null);
    if (activeChatId) {
      const prevModel = currentSession?.model ?? null;
      const prevProfileId = currentSession?.profile_id ?? null;

      setIsSaving(true);
      updateSessionModel(activeChatId, m.id, m.profile_id);

      try {
        const res = await fetch(`${backendUrl}/chats/${activeChatId}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            model: m.id,
            profile_id: m.profile_id,
          }),
        });
        if (!res.ok) {
          throw new Error(res.statusText || `HTTP ${res.status}`);
        }
        recordRecent(m);
        setIsOpen(false);
      } catch (err) {
        updateSessionModel(activeChatId, prevModel, prevProfileId);
        setSelectionError(t("chat.modelSaveError"));
        console.error("Failed to update session model:", err);
      } finally {
        setIsSaving(false);
      }
    } else {
      setPendingNewChatModel({
        model: m.id,
        profile_id: m.profile_id,
      });
      recordRecent(m);
      setIsOpen(false);
    }
  };

  return (
    <div className="min-w-0 max-w-[16rem] text-left">
      <Popover.Root open={isOpen} onOpenChange={setIsOpen}>
        <Popover.Trigger
          className="flex h-11 sm:h-8 min-w-11 sm:min-w-0 pointer-coarse:h-11 pointer-coarse:min-w-11 w-max max-w-full items-center justify-center gap-1 sm:gap-1.5 px-1.5 sm:px-3 rounded-full text-xs font-medium text-app-text-muted hover:text-app-text hover:bg-app-item-hover data-popup-open:bg-app-item-hover transition-colors cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-app-text"
          title={activeModel.id ? `${activeModel.profile_name}: ${activeModel.name || activeModel.id}` : t("chat.selectModel")}
          aria-label={activeModel.id ? `${t("chat.selectModel")}: ${activeModel.name || activeModel.id}` : t("chat.selectModel")}
          onKeyDown={(event) => {
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              setIsOpen(true);
            }
          }}
        >
          <span className="min-w-0 truncate">{activeModel.name || activeModel.id || t("chat.selectModel")}</span>
          <ChevronDown size={12} aria-hidden="true" className="shrink-0" />
        </Popover.Trigger>

        <Popover.Portal>
          <Popover.Positioner side="top" align="start" sideOffset={8} collisionPadding={12} className="z-50">
            <Popover.Popup
              initialFocus={(interactionType) => !["mouse", "touch", "pen"].includes(interactionType)}
              className="flex w-96 max-w-[calc(100vw-24px)] max-h-[min(520px,var(--available-height))] flex-col rounded-xl bg-app-dropdown border border-app-border-strong shadow-lg text-app-text focus-visible:outline-2 focus-visible:outline-app-text"
            >
              <ModelPickerPanel
                models={availableModels}
                activeModel={activeModel}
                favorites={favorites}
                recent={recent}
                isSaving={isSaving}
                error={selectionError}
                catalogStatus={modelCatalogStatus}
                onSelect={handleSelectModel}
                onToggleFavorite={toggleFavorite}
              />
            </Popover.Popup>
          </Popover.Positioner>
        </Popover.Portal>
      </Popover.Root>
    </div>
  );
}
