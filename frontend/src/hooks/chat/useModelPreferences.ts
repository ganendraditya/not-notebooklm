import { useEffect, useState } from "react";
import { useChatStore, type WorkspaceModel } from "@/stores/chatStore";
import { MODEL_PREFERENCES_KEY, RECENT_MODEL_LIMIT, modelKey, readModelPreferences, syncRememberedModelSelection, type ModelPreferences } from "@/lib/model-preferences";

export { MODEL_PREFERENCES_KEY, modelKey } from "@/lib/model-preferences";

export function useModelPreferences() {
  const [preferences, setPreferences] = useState<ModelPreferences>({ favorites: [], recent: [] });
  const [hydrated, setHydrated] = useState(false);

  useEffect(() => {
    setPreferences(readModelPreferences());
    syncRememberedModelSelection();
    setHydrated(true);
    const onStorage = (event: StorageEvent) => {
      if (event.key !== MODEL_PREFERENCES_KEY && event.key !== null) return;
      syncRememberedModelSelection(true);
      setPreferences(readModelPreferences());
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  useEffect(() => {
    if (!hydrated) return;
    try {
      localStorage.setItem(MODEL_PREFERENCES_KEY, JSON.stringify(preferences));
    } catch {}
  }, [preferences, hydrated]);

  const toggleFavorite = (model: WorkspaceModel) => {
    const key = modelKey(model);
    setPreferences((previous) => ({
      ...previous,
      favorites: previous.favorites.includes(key)
        ? previous.favorites.filter((favorite) => favorite !== key)
        : [...previous.favorites, key],
    }));
  };

  const recordRecent = (model: WorkspaceModel) => {
    const key = modelKey(model);
    useChatStore.getState().setLastSelectedModelKey(key);
    setPreferences((previous) => ({
      ...previous,
      recent: [key, ...previous.recent.filter((recent) => recent !== key)].slice(0, RECENT_MODEL_LIMIT),
    }));
  };

  return { ...preferences, toggleFavorite, recordRecent };
}
