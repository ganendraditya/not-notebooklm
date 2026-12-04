import { useRef, useEffect, useCallback } from "react";
import { type ChatSession, type ChatMessage, type WorkspaceModel, useChatStore } from "@/stores/chatStore";
import { type Document, type PendingSourceItem, type TargetedSource } from "@/stores/documentStore";
import { type ChatJobState } from "./useChatStream";
import { formatDefaultSessionTitle } from "@/lib/utils";
import { fetchWorkspaceModels, hasUnavailableChatModel, ModelRequiredError, resolveNewChatModel } from "@/lib/workspace-models";
import { syncRememberedModelSelection } from "@/lib/model-preferences";
import { chatRequiresModel, setChatRequiresModel } from "@/lib/new-chat-models";
import { pendingChatModelUpdate, persistChatModel } from "@/lib/chat-model-binding";

export function useChatSession(
  backendUrl: string,
  sessions: ChatSession[],
  setSessions: (sessions: ChatSession[]) => void,
  activeChatId: string | null,
  setActiveChatId: (id: string | null) => void,
  setDocuments: (docs: Document[]) => void,
  setPendingSources: (sources: PendingSourceItem[]) => void,
  setMessages: (messages: ChatMessage[]) => void,
  setTargetedSource: (source: TargetedSource | null) => void,
  setViewingDoc: (doc: Document | null) => void,
  setQueuedPrompts: (prompts: string[]) => void,
  setIsLoading: (loading: boolean) => void,
  setActiveStatus: (status: string | null) => void,
  setCurrentView: (view: "chat" | "library" | "search") => void,
  updateSessionsList: (updater: (prev: ChatSession[]) => ChatSession[]) => void,
  getChatJob: (id: string) => ChatJobState,
  activeChatIdRef: React.MutableRefObject<string | null>
) {

  useEffect(() => {
    activeChatIdRef.current = activeChatId;
  }, [activeChatId, activeChatIdRef]);

  const pendingSessionCreationRef = useRef<Promise<string> | null>(null);
  const modelsRequestRef = useRef<Promise<WorkspaceModel[]> | null>(null);
  const handleSelectChatRef = useRef<(id: string) => void>(() => {});

  const handleSelectChat = useCallback((id: string) => {
    setCurrentView("chat");
    try {
      localStorage.setItem("last_active_chat_id", id);
    } catch {}
    const prevChatId = activeChatIdRef.current;
    if (prevChatId && prevChatId !== id) {
      if (useChatStore.getState().sessionExecutions[prevChatId]?.status === "completed") {
        useChatStore.getState().dismissSessionExecution(prevChatId);
      }
    }
    if (activeChatId === id) {
      setViewingDoc(null);
      return;
    }

    setActiveChatId(id);
    setViewingDoc(null);
    setPendingSources([]);

    // Sync loading & queue state for the selected chat
    const job = getChatJob(id);
    setIsLoading(job.isProcessing);
    setActiveStatus(job.status);
    setQueuedPrompts(job.queue.map(q => q.text));

    // Immediately reflect the selected chat's messages to prevent showing stale messages from previous chat
    if (job.isProcessing) {
      const inFlight: ChatMessage[] = [];
      if (job.inFlightUserMsg) inFlight.push(job.inFlightUserMsg);
      if (job.inFlightStreamingMsg) inFlight.push(job.inFlightStreamingMsg);
      setMessages([...(job.baseMessages || []), ...inFlight]);
    } else if (job.lastCompletedMessages) {
      setMessages(job.lastCompletedMessages);
    } else {
      setMessages([]);
    }

    fetch(`${backendUrl}/chats/${id}`)
        .then(res => res.json())
        .then(data => {
          // Only apply if user is still looking at this chat and not currently in active streaming
          if (activeChatIdRef.current === id) {
            const currentJob = getChatJob(id);
            setDocuments(data.documents || []);
            if (data.model !== undefined) {
              useChatStore.getState().updateSessionModel(id, data.model, data.profile_id);
            }
            if (!currentJob.isProcessing) {
              currentJob.lastCompletedMessages = data.messages || [];
              setMessages(data.messages || []);
            } else {
              const dbMessages: ChatMessage[] = data.messages || [];
              let userMsgIndexInDb = -1;
              if (currentJob.inFlightUserMsg) {
                for (let i = dbMessages.length - 1; i >= 0; i--) {
                  if (dbMessages[i].role === "user" && dbMessages[i].content === currentJob.inFlightUserMsg.content) {
                    userMsgIndexInDb = i;
                    break;
                  }
                }
              }

              if (userMsgIndexInDb !== -1) {
                // Strip this in-flight turn and any subsequent messages from baseMessages to prevent duplicates
                currentJob.baseMessages = dbMessages.slice(0, userMsgIndexInDb);
              } else {
                currentJob.baseMessages = dbMessages;
              }

              const inFlight: ChatMessage[] = [];
              if (currentJob.inFlightUserMsg) inFlight.push(currentJob.inFlightUserMsg);
              if (currentJob.inFlightStreamingMsg) inFlight.push(currentJob.inFlightStreamingMsg);
              setMessages([...currentJob.baseMessages, ...inFlight]);
            }
          }
        })
        .catch(err => {
          console.error("Failed to fetch chat details:", err);
          // Fallback to query all documents if detail endpoint fails
          fetch(`${backendUrl}/chats`)
            .then(r => r.json())
            .then(sList => {
              try {
                const pinnedStorage = JSON.parse(localStorage.getItem("pinned_chats") || "[]") as string[];
                const pinnedSet = new Set(pinnedStorage);
                setSessions((sList || []).map((s: ChatSession) => ({
                  ...s,
                  is_pinned: pinnedSet.has(s.id)
                })));
              } catch {
                setSessions(sList || []);
              }
            });
        });
  }, [
    activeChatId,
    backendUrl,
    setCurrentView,
    setActiveChatId,
    setViewingDoc,
    setPendingSources,
    getChatJob,
    setIsLoading,
    setActiveStatus,
    setQueuedPrompts,
    activeChatIdRef,
    setDocuments,
    setMessages,
    setSessions
  ]);

  useEffect(() => {
    handleSelectChatRef.current = handleSelectChat;
  }, [handleSelectChat]);

  // Fetch all sessions on mount & restore the last active chat (or New Chat)
  useEffect(() => {
    fetch(`${backendUrl}/chats`)
      .then(res => res.json())
      .then(data => {
        const hydrated = (data || []).map((s: ChatSession) => ({
          ...s,
          is_pinned: Boolean(s.is_pinned)
        }));
        setSessions(hydrated);

        if (!activeChatId && handleSelectChatRef.current) {
          let savedChatId: string | null = null;
          try {
            savedChatId = localStorage.getItem("last_active_chat_id");
          } catch {}

          if (savedChatId && hydrated.some((s: ChatSession) => s.id === savedChatId)) {
            // Restore the exact chat the user was viewing before refresh
            handleSelectChatRef.current(savedChatId);
          } else if (savedChatId === "") {
            // User was intentionally on New Chat before refresh, stay on New Chat
          } else if (hydrated.length > 0) {
            // Fallback for first-time visitors who haven't selected anything yet
            handleSelectChatRef.current(hydrated[0].id);
          }
        }
      })
      .catch(err => console.error("Failed to fetch sessions:", err));

    // Fetch available models for workspace dynamic model switching
    let disposed = false;
    const fetchAvailableModels = async () => {
      useChatStore.getState().setModelCatalogStatus("loading");
      try {
        const { availableModels, hiddenModels } = await fetchWorkspaceModels(backendUrl);
        if (!disposed) useChatStore.getState().setAvailableModels(availableModels, hiddenModels);
        return availableModels;
      } catch (err) {
        if (!disposed) useChatStore.getState().setModelCatalogStatus("error");
        console.debug("Failed to fetch available models:", err);
        return useChatStore.getState().availableModels;
      }
    };
    const refreshModels = () => {
      if (modelsRequestRef.current) return;
      const request = fetchAvailableModels();
      modelsRequestRef.current = request;
      void request.finally(() => { if (modelsRequestRef.current === request) modelsRequestRef.current = null; });
    };
    refreshModels();
    window.addEventListener("focus", refreshModels);
    return () => { disposed = true; modelsRequestRef.current = null; window.removeEventListener("focus", refreshModels); };
    // Intentionally run once on component mount to hydrate sessions from persistent storage
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Dynamically update document title based on active chat
  useEffect(() => {
    if (activeChatId) {
      const activeSession = sessions.find(s => s.id === activeChatId);
      if (activeSession && activeSession.title) {
        document.title = `${activeSession.title} - NotbookLM`;
      } else {
        document.title = "NotbookLM";
      }
    } else {
      document.title = "NotbookLM";
    }
  }, [activeChatId, sessions]);

  const handleEnsureChatSession = async (suggestedTitle?: string, requireModel = false): Promise<string> => {
    // Fast path: session already active (check both ref and state)
    const existingId = activeChatIdRef.current || activeChatId;
    if (existingId) {
      if (requireModel) {
        await pendingChatModelUpdate(existingId);
        await modelsRequestRef.current;
        const { availableModels, hiddenModels, modelCatalogStatus, sessions, pendingNewChatModel } = useChatStore.getState();
        const session = sessions.find((item) => item.id === existingId);
        const requiresModel = chatRequiresModel(existingId);
        const staleBinding = modelCatalogStatus === "ready" && hasUnavailableChatModel(availableModels, hiddenModels, session);
        if (requiresModel || staleBinding) {
          const selected = resolveNewChatModel(availableModels, syncRememberedModelSelection(), requiresModel ? pendingNewChatModel : null);
          if (!selected) throw new ModelRequiredError();
          await persistChatModel(backendUrl, existingId, selected);
          if (requiresModel) useChatStore.getState().setPendingNewChatModel(null);
        }
      }
      return existingId;
    }

    // Mutex: If a session creation request is already in-flight, await the same promise
    if (pendingSessionCreationRef.current) {
      const id = await pendingSessionCreationRef.current;
      return requireModel ? handleEnsureChatSession(suggestedTitle, true) : id;
    }

    pendingSessionCreationRef.current = (async () => {
      try {
        // Initial clean default title while AI generates the smart topic name post-response
        const title = suggestedTitle?.trim() || formatDefaultSessionTitle();
        await modelsRequestRef.current;
        const { availableModels, pendingNewChatModel } = useChatStore.getState();
        const selectedModel = resolveNewChatModel(availableModels, syncRememberedModelSelection(), pendingNewChatModel);
        if (requireModel && !selectedModel) throw new ModelRequiredError();

        const res = await fetch(`${backendUrl}/chats`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ 
            title,
            model: selectedModel?.id,
            profile_id: selectedModel?.profile_id
          })
        });
        if (!res.ok) {
          throw new Error(`Failed to create chat session: ${res.status} ${res.statusText}`);
        }
        const newChat = await res.json();
        if (!selectedModel) setChatRequiresModel(newChat.id, true);
        useChatStore.getState().setPendingNewChatModel(null);
        try {
          localStorage.setItem("last_active_chat_id", newChat.id);
        } catch {}
        activeChatIdRef.current = newChat.id;
        updateSessionsList(prev => [newChat, ...prev.filter(s => s.id !== newChat.id)]);
        setActiveChatId(newChat.id);
        return newChat.id as string;
      } catch (err) {
        console.error("Failed to auto-create chat session:", err);
        throw err;
      } finally {
        pendingSessionCreationRef.current = null;
      }
    })();

    return await pendingSessionCreationRef.current;
  };

  const handleCreateChat = () => {
    try {
      localStorage.setItem("last_active_chat_id", "");
    } catch {}
    const prevChatId = activeChatIdRef.current;
    if (prevChatId && useChatStore.getState().sessionExecutions[prevChatId]?.status === "completed") {
      useChatStore.getState().dismissSessionExecution(prevChatId);
    }
    activeChatIdRef.current = null;
    pendingSessionCreationRef.current = null;
    setActiveChatId(null);
    setDocuments([]);
    setPendingSources([]);
    setMessages([]);
    setTargetedSource(null);
    setViewingDoc(null);
    setQueuedPrompts([]);
    setIsLoading(false);
    setActiveStatus(null);
    setCurrentView("chat");
  };

  const handleDeleteChat = async (id: string) => {
    try {
      useChatStore.getState().dismissSessionExecution(id);
      await fetch(`${backendUrl}/chats/${id}`, { method: "DELETE" });
      updateSessionsList(prev => prev.filter(s => s.id !== id));
      if (activeChatId === id) {
        handleCreateChat();
      }
    } catch (err) {
      console.error("Failed to delete chat:", err);
    }
  };

  const handleRenameChat = async (id: string, newTitle: string) => {
    try {
      const res = await fetch(`${backendUrl}/chats/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: newTitle })
      });
      if (res.ok) {
        const updated = await res.json();
        updateSessionsList(prev => prev.map(s => s.id === id ? { ...s, title: updated.title } : s));
      }
    } catch (err) {
      console.error("Failed to rename chat:", err);
    }
  };

  const handleTogglePinChat = async (id: string) => {
    const targetSession = sessions.find(s => s.id === id);
    const nextPinnedState = targetSession ? !targetSession.is_pinned : true;

    // Optimistic UI update
    updateSessionsList(prev => prev.map(s => s.id === id ? { ...s, is_pinned: nextPinnedState } : s));

    try {
      const res = await fetch(`${backendUrl}/chats/${id}/pin`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ is_pinned: nextPinnedState })
      });
      if (!res.ok) {
        // Revert on failure
        updateSessionsList(prev => prev.map(s => s.id === id ? { ...s, is_pinned: !nextPinnedState } : s));
      }
    } catch (e) {
      console.error("Failed to sync pinned chat state to backend:", e);
      updateSessionsList(prev => prev.map(s => s.id === id ? { ...s, is_pinned: !nextPinnedState } : s));
    }
  };

  return {
    activeChatIdRef,
    handleEnsureChatSession,
    handleCreateChat,
    handleSelectChat,
    handleDeleteChat,
    handleRenameChat,
    handleTogglePinChat
  };
}
