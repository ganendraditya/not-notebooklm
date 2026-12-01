import { useChatStore, type ChatSession, type WorkspaceModel } from "@/stores/chatStore";
import { modelKey, readModelPreferences } from "./model-preferences";

export class ModelRequiredError extends Error {
  constructor() { super("No available model for this new chat"); }
}

function isWorkspaceModel(value: unknown): value is WorkspaceModel {
  return typeof value === "object" && value !== null
    && "id" in value && typeof value.id === "string"
    && "name" in value && typeof value.name === "string"
    && "profile_id" in value && typeof value.profile_id === "string"
    && "profile_name" in value && typeof value.profile_name === "string"
    && (!("protocol" in value) || value.protocol === "openai" || value.protocol === "anthropic")
    && (!("is_default" in value) || typeof value.is_default === "boolean");
}

export function resolveNewChatModel(models: WorkspaceModel[], lastSelectedKey?: string, pending?: { model: string; profile_id: string } | null): WorkspaceModel | undefined {
  return models.find((model) => pending?.model === model.id && pending.profile_id === model.profile_id)
    || models.find((model) => modelKey(model) === lastSelectedKey)
    || models[0];
}

export function findBoundChatModel(models: WorkspaceModel[], session?: ChatSession | null): WorkspaceModel | undefined {
  return models.find((model) => model.id === session?.model && (!session.profile_id || model.profile_id === session.profile_id));
}

export function hasUnavailableChatModel(models: WorkspaceModel[], session?: ChatSession | null): boolean {
  return !!session?.model && !findBoundChatModel(models, session);
}

export async function repairUnavailableChatModel(backendUrl: string, chatId: string, signal: AbortSignal): Promise<void> {
  const { availableModels, modelCatalogStatus, sessions, lastSelectedModelKey } = useChatStore.getState();
  const session = sessions.find((item) => item.id === chatId);
  if (modelCatalogStatus !== "ready" || !session?.model || findBoundChatModel(availableModels, session)) return;

  const replacement = resolveNewChatModel(availableModels, lastSelectedModelKey || readModelPreferences().recent[0]);
  if (!replacement) throw new Error("No enabled chat model is available");
  const response = await fetch(`${backendUrl}/chats/${chatId}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: replacement.id, profile_id: replacement.profile_id }),
    signal,
  });
  if (!response.ok) throw new Error(`Failed to update the chat model: HTTP ${response.status}`);
  useChatStore.getState().updateSessionModel(chatId, replacement.id, replacement.profile_id);
}

export async function fetchWorkspaceModels(backendUrl: string): Promise<WorkspaceModel[]> {
  const response = await fetch(`${backendUrl}/llm/models`);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const data: unknown = await response.json();
  if (typeof data !== "object" || data === null || !("workspace_models" in data) || !Array.isArray(data.workspace_models)) throw new Error("Model list unavailable");
  if (!data.workspace_models.every(isWorkspaceModel)) throw new Error("Invalid model list");
  return data.workspace_models as WorkspaceModel[];
}
