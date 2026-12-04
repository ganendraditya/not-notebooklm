import { useRef } from "react";
import { type ChatMessage, type Attachment, useChatStore } from "@/stores/chatStore";
import { useDocumentStore } from "@/stores/documentStore";
import { consumeSSEStream } from "@/lib/sse";
import { sendSystemNotification } from "@/lib/notifications";
import { createSmoothTextStreamer } from "@/lib/smoothStreamer";
import { parseChatDeleteProposal, parseSourceRenameEvent, type ChatSourceRename } from "@/lib/sourceActions";
import { formatExecutionDuration } from "@/lib/utils";
import { repairUnavailableChatModel } from "@/lib/workspace-models";
import { createAnswerCompletionTracker } from "@/lib/answerMetadata";

// Queue now needs to store attachments too
export interface QueuedMessage {
  text: string;
  attachments?: Attachment[];
  sourceSnapshot?: Array<{ docId: number; title?: string; filename: string }>;
}

export interface ChatJobState {
  controller: AbortController | null;
  queue: QueuedMessage[];
  isProcessing: boolean;
  status: string | null;
  inFlightUserMsg: ChatMessage | null;
  inFlightStreamingMsg: ChatMessage | null;
  baseMessages: ChatMessage[];
  lastCompletedMessages: ChatMessage[] | null;
}

const getTimestampNow = () => Date.now();

export function useChatStream(
  backendUrl: string,
  activeChatIdRef: React.MutableRefObject<string | null>,
  messages: ChatMessage[],
  setMessages: (msgs: ChatMessage[]) => void,
  setIsLoading: (loading: boolean) => void,
  setActiveStatus: (status: string | null) => void,
  setQueuedPrompts: (prompts: string[]) => void,
  bumpSessionToTop: (id: string) => void,
  updateSessionsList: (updater: (prev: any[]) => any[]) => void,
  updateMessagesList: (updater: (prev: ChatMessage[]) => ChatMessage[]) => void,
  handleEnsureChatSessionRef: React.MutableRefObject<(suggestedTitle?: string) => Promise<string>>,
  onDeleteProposal?: (proposal: { chatId: string; documentIds: number[] }) => void,
  onSourceRenamed?: (rename: ChatSourceRename) => void
) {
  const chatJobsRef = useRef<Map<string, ChatJobState>>(new Map());

  const getChatJob = (chatId: string): ChatJobState => {
    if (!chatJobsRef.current.has(chatId)) {
      chatJobsRef.current.set(chatId, {
        controller: null,
        queue: [],
        isProcessing: false,
        status: null,
        inFlightUserMsg: null,
        inFlightStreamingMsg: null,
        baseMessages: [],
        lastCompletedMessages: null,
      });
    }
    return chatJobsRef.current.get(chatId)!;
  };

  const recordSessionCompletion = (targetChatId: string) => {
    const currentExec = useChatStore.getState().sessionExecutions[targetChatId];
    const startTime = currentExec?.startedAt || getTimestampNow();
    const elapsedSec = Math.max(1, Math.round((getTimestampNow() - startTime) / 1000));
    const formattedDuration = formatExecutionDuration(elapsedSec);

    useChatStore.getState().setSessionExecution(targetChatId, {
      status: "completed",
      startedAt: startTime,
      durationFormatted: formattedDuration,
    });
  };

  const processNextInQueue = async (targetChatId: string) => {
    const job = getChatJob(targetChatId);
    if (job.queue.length === 0) {
      job.isProcessing = false;
      job.status = null;
      if (activeChatIdRef.current === targetChatId) {
        setIsLoading(false);
        setActiveStatus(null);
        setQueuedPrompts([]);
      }
      return;
    }

    const nextMessage = job.queue.shift()!;
    job.isProcessing = true;
    job.status = "Analyzing query & reasoning...";
    useChatStore.getState().setSessionExecution(targetChatId, {
      status: "running",
      startedAt: getTimestampNow(),
    });

    const newMsg: ChatMessage = { 
      role: "user", 
      content: nextMessage.text, 
      created_at: new Date().toISOString(),
      attachments: nextMessage.attachments
    };
    const assistantPlaceholder: ChatMessage = {
      role: "assistant",
      content: "",
      created_at: new Date().toISOString(),
      isStreaming: true
    };

    job.inFlightUserMsg = newMsg;
    job.inFlightStreamingMsg = assistantPlaceholder;

    if (activeChatIdRef.current === targetChatId) {
      job.baseMessages = [...useChatStore.getState().messages];
      setQueuedPrompts(job.queue.map(q => q.text));
      setIsLoading(true);
      setActiveStatus(job.status);
      updateMessagesList(prev => [...prev, newMsg, assistantPlaceholder]);
    } else {
      job.baseMessages = job.lastCompletedMessages ? [...job.lastCompletedMessages] : [];
    }

    const controller = new AbortController();
    job.controller = controller;
    let latestAsstMsg: any = null;
    const completion = createAnswerCompletionTracker(backendUrl, targetChatId);
    let smoother: ReturnType<typeof createSmoothTextStreamer> | undefined;

    try {
      bumpSessionToTop(targetChatId);

      completion.start();
      await repairUnavailableChatModel(backendUrl, targetChatId, controller.signal);
      const res = await fetch(`${backendUrl}/chats/${targetChatId}/message_stream`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ 
          message: nextMessage.text,
          attachments: nextMessage.attachments,
          source_snapshot: nextMessage.sourceSnapshot?.map((source) => ({
            doc_id: source.docId,
            title: source.title ?? null,
            filename: source.filename,
          })),
        }),
        signal: controller.signal
      });

      const textStream = createSmoothTextStreamer({
        onUpdate: (displayed) => {
          job.inFlightStreamingMsg = {
            role: "assistant",
            content: displayed,
            created_at: job.inFlightStreamingMsg?.created_at || new Date().toISOString(),
            isStreaming: true
          };
          if (activeChatIdRef.current === targetChatId) {
            updateMessagesList(prev => {
              const lastIdx = prev.length - 1;
              if (lastIdx >= 0 && prev[lastIdx].role === "assistant") {
                const targetMsg = prev[lastIdx];
                return [
                  ...prev.slice(0, lastIdx),
                  { ...targetMsg, content: displayed, isStreaming: true }
                ];
              } else {
                return [
                  ...prev,
                  { role: "assistant", content: displayed, created_at: new Date().toISOString(), isStreaming: true }
                ];
              }
            });
          }
        },
        onDone: () => {
          if (controller.signal.aborted || !latestAsstMsg) return;
          const asstMsg = latestAsstMsg || { role: "assistant", content: "", created_at: new Date().toISOString() };
          const finalizedAsst = completion.finish(asstMsg);
          if (job.controller === controller) job.controller = null;
          if (activeChatIdRef.current === targetChatId) {
            updateMessagesList(prev => {
              const lastIdx = prev.length - 1;
              if (lastIdx >= 0 && prev[lastIdx].role === "assistant") {
                return [...prev.slice(0, lastIdx), finalizedAsst];
              }
              return [...prev, finalizedAsst];
            });
            setIsLoading(false);
            setActiveStatus(null);
          }
          job.lastCompletedMessages = [
            ...(job.baseMessages || []),
            ...(job.inFlightUserMsg ? [job.inFlightUserMsg] : []),
            finalizedAsst
          ];
          job.isProcessing = false;
          job.status = null;
          job.inFlightUserMsg = null;
          job.inFlightStreamingMsg = null;
          job.baseMessages = [];

          recordSessionCompletion(targetChatId);

          // Trigger system / browser notification if user is away in another tab
          const cleanPreview = (asstMsg.content || "")
            .replace(/<!--[\s\S]*?-->/g, "")
            .replace(/\[\^(\d+)\]/g, "")
            .trim();
          sendSystemNotification({
            category: "responses",
            titleKey: "notify.responseCompleteTitle",
            title: "NotbookLM: Response Ready",
            body: cleanPreview,
            bodyKey: "notify.responseCompleteBody",
          });

          const deleteProposal = parseChatDeleteProposal(asstMsg.content, targetChatId);
          if (deleteProposal) onDeleteProposal?.(deleteProposal);

          // Process next queued prompt if user entered messages while generation was in progress
          if (job.queue.length > 0) {
            processNextInQueue(targetChatId);
          }
        }
      });
      smoother = textStream;
      controller.signal.addEventListener("abort", () => textStream.stop(), { once: true });

      await consumeSSEStream(res, (data: any) => {
        if (data.type === "title_update" && data.title) {
          const updatedTitle = data.title;
          updateSessionsList(prev => prev.map(s => s.id === targetChatId ? { ...s, title: updatedTitle } : s));
          useChatStore.getState().updateSessionsList(prev => prev.map(s => s.id === targetChatId ? { ...s, title: updatedTitle } : s));
          if (activeChatIdRef.current === targetChatId) {
            document.title = `${updatedTitle} - NotbookLM`;
          }
        } else if (data.type === "status") {
          const statusText = data.text || data.data;
          if (statusText) {
            job.status = statusText;
            if (activeChatIdRef.current === targetChatId) {
              setActiveStatus(statusText);
            }
          }
        } else if (data.type === "clear_delta" || data.type === "reset_stream") {
          textStream.reset("");
        } else if (data.type === "delta") {
          const chunkText = data.text ?? data.data ?? "";
          if (chunkText) {
            textStream.pushDelta(chunkText);
          }
        } else if (data.type === "done") {
          latestAsstMsg = data.message || { role: "assistant", content: data.data || "", created_at: new Date().toISOString() };
          textStream.finish();
        } else if (data.type === "source_renamed") {
          const rename = parseSourceRenameEvent(data, targetChatId);
          if (rename) onSourceRenamed?.(rename);
        } else if (data.type === "error") {
          textStream.stop();
          const errorMsg = data.message || { role: "assistant", content: `⚠️ ${data.data || "Error processing request"}`, created_at: new Date().toISOString() };
          if (activeChatIdRef.current === targetChatId) {
            updateMessagesList(prev => [...prev, errorMsg]);
          }
          sendSystemNotification({
            category: "responses",
            titleKey: "notify.errorTitle",
            title: "NotbookLM: An Error Occurred",
            body: data.data,
            bodyKey: "notify.errorBody",
          });
        }
      });
    } catch (err: any) {
      smoother?.stop();
      if (err?.name === "AbortError") {
        console.log(`Generation stopped by user for chat ${targetChatId}`);
        if (activeChatIdRef.current === targetChatId) {
          updateMessagesList(prev => [
            ...prev,
            { role: "assistant", content: "*(Response generation stopped by user)*", created_at: new Date().toISOString() }
          ]);
        }
        return; // Halt further queued processing on user abort
      } else {
        console.error("Failed to send queued message:", err);
        if (activeChatIdRef.current === targetChatId) {
          updateMessagesList(prev => [
            ...prev,
            { role: "assistant", content: "⚠️ Sorry, an error occurred while connecting to the AI server.", created_at: new Date().toISOString() }
          ]);
        }
      }
    } finally {
      if (job.controller === controller && (!latestAsstMsg || controller.signal.aborted)) {
        job.controller = null;
        job.status = null;
        if (activeChatIdRef.current === targetChatId) {
          setActiveStatus(null);
        }
      }
      // If no valid response was completed (e.g. aborted or errored out), clean up loading state immediately
      if (!latestAsstMsg || controller.signal.aborted) {
        smoother?.stop();
        job.isProcessing = false;
        job.inFlightUserMsg = null;
        job.inFlightStreamingMsg = null;
        job.baseMessages = [];
        useChatStore.getState().dismissSessionExecution(targetChatId);
        if (activeChatIdRef.current === targetChatId) {
          setIsLoading(false);
        }
        if (job.queue.length > 0 && !controller.signal.aborted) {
          await processNextInQueue(targetChatId);
        }
      }
    }
  };

  const handleStopGeneration = () => {
    const currentChatId = activeChatIdRef.current;
    if (!currentChatId) return;

    const job = getChatJob(currentChatId);
    if (job.controller) {
      job.controller.abort();
      job.controller = null;
    }
    job.queue = [];
    job.isProcessing = false;
    job.status = null;
    job.inFlightUserMsg = null;
    job.inFlightStreamingMsg = null;
    job.baseMessages = [];
    useChatStore.getState().dismissSessionExecution(currentChatId);

    setQueuedPrompts([]);
    setIsLoading(false);
    setActiveStatus(null);
  };

  const handleRemoveQueuedPrompt = (index: number) => {
    const currentChatId = activeChatIdRef.current;
    if (!currentChatId) return;
    const job = getChatJob(currentChatId);
    job.queue = job.queue.filter((_, i) => i !== index);
    setQueuedPrompts(job.queue.map(q => q.text));
  };

  const handlePromoteQueuedPrompt = async (index: number) => {
    const currentChatId = activeChatIdRef.current;
    if (!currentChatId) return;
    const job = getChatJob(currentChatId);
    const promptToPromote = job.queue[index];
    if (!promptToPromote) return;

    // 1. Remove this item from the queue list
    job.queue = job.queue.filter((_, i) => i !== index);
    setQueuedPrompts(job.queue.map(q => q.text));

    // 2. Abort current ongoing generation for this chat
    if (job.controller) {
      job.controller.abort();
      job.controller = null;
    }
    job.inFlightUserMsg = null;
    job.inFlightStreamingMsg = null;
    job.baseMessages = [];

    // 3. Put the promoted prompt as next and start processing immediately
    job.queue = [promptToPromote, ...job.queue];
    job.isProcessing = false;
    setIsLoading(false);

    await processNextInQueue(currentChatId);
  };

  const handleSendMessage = async (text: string, attachments?: Attachment[]) => {
    let currentChatId = activeChatIdRef.current;
    if (!currentChatId) {
      currentChatId = await handleEnsureChatSessionRef.current();
    }
    if (!currentChatId) return;

    const job = getChatJob(currentChatId);

    const sourceSnapshot = useDocumentStore.getState().documents.map((document) => ({
      docId: document.id,
      title: document.title,
      filename: document.filename,
    }));

    if (job.isProcessing) {
      // If AI is currently generating for this chat, add to queue
      job.queue.push({ text, attachments, sourceSnapshot });
      if (activeChatIdRef.current === currentChatId) {
        setQueuedPrompts(job.queue.map(q => q.text));
      }
      return;
    }

    job.queue.push({ text, attachments, sourceSnapshot });
    if (activeChatIdRef.current === currentChatId) {
      setQueuedPrompts(job.queue.map(q => q.text));
    }

    await processNextInQueue(currentChatId);
  };

  const handleEditMessage = async (messageIndex: number, newContent: string) => {
    let currentChatId = activeChatIdRef.current;
    if (!currentChatId) {
      currentChatId = await handleEnsureChatSessionRef.current(newContent);
    }
    if (!currentChatId) return;

    const sourceSnapshot = useDocumentStore.getState().documents.map((document) => ({
      docId: document.id,
      title: document.title,
      filename: document.filename,
    }));

    const job = getChatJob(currentChatId);

    // Abort any ongoing request and clear pending queue on edit
    if (job.controller) {
      job.controller.abort();
      job.controller = null;
    }
    job.queue = [];
    job.isProcessing = true;
    job.status = "Analyzing query & reasoning...";
    useChatStore.getState().setSessionExecution(currentChatId, {
      status: "running",
      startedAt: getTimestampNow(),
    });

    if (activeChatIdRef.current === currentChatId) {
      setQueuedPrompts([]);
      setIsLoading(true);
      setActiveStatus(job.status);
    }

    const controller = new AbortController();
    job.controller = controller;

    bumpSessionToTop(currentChatId);

    // Optimistically update message list: keep messages up to messageIndex, replace at messageIndex, remove subsequent responses
    const updatedUserMsg: ChatMessage = { role: "user", content: newContent, created_at: new Date().toISOString() };
    const assistantPlaceholder: ChatMessage = { role: "assistant", content: "", created_at: new Date().toISOString(), isStreaming: true };
    job.inFlightUserMsg = updatedUserMsg;
    job.inFlightStreamingMsg = assistantPlaceholder;
    if (activeChatIdRef.current === currentChatId) {
      job.baseMessages = useChatStore.getState().messages.slice(0, messageIndex);
      updateMessagesList(prev => [...prev.slice(0, messageIndex), updatedUserMsg, assistantPlaceholder]);
    } else {
      job.baseMessages = job.lastCompletedMessages ? job.lastCompletedMessages.slice(0, messageIndex) : [];
    }

    let latestAsstMsg: any = null;
    const completion = createAnswerCompletionTracker(backendUrl, currentChatId);

    const smoother = createSmoothTextStreamer({
      onUpdate: (displayed) => {
        job.inFlightStreamingMsg = {
          role: "assistant",
          content: displayed,
          created_at: job.inFlightStreamingMsg?.created_at || new Date().toISOString(),
          isStreaming: true
        };
        if (activeChatIdRef.current === currentChatId) {
          updateMessagesList(prev => {
            const lastMsg = prev[prev.length - 1];
            if (lastMsg && lastMsg.role === "assistant" && lastMsg.isStreaming) {
              return [
                ...prev.slice(0, -1),
                { ...lastMsg, content: displayed }
              ];
            } else {
              return [
                ...prev,
                { role: "assistant", content: displayed, created_at: new Date().toISOString(), isStreaming: true }
              ];
            }
          });
        }
      },
      onDone: () => {
        if (controller.signal.aborted || !latestAsstMsg) return;
        const asstMsg = latestAsstMsg || { role: "assistant", content: "", created_at: new Date().toISOString() };
        const finalizedAsst = completion.finish(asstMsg);
        if (job.controller === controller) job.controller = null;
        if (activeChatIdRef.current === currentChatId) {
          updateMessagesList(prev => {
            const lastMsg = prev[prev.length - 1];
            if (lastMsg && lastMsg.role === "assistant" && lastMsg.isStreaming) {
              return [...prev.slice(0, -1), finalizedAsst];
            }
            return [...prev, finalizedAsst];
          });
          setIsLoading(false);
          setActiveStatus(null);
        }
        job.lastCompletedMessages = [
          ...(job.baseMessages || []),
          ...(job.inFlightUserMsg ? [job.inFlightUserMsg] : []),
          finalizedAsst
        ];
        job.isProcessing = false;
        job.status = null;
        job.inFlightUserMsg = null;
        job.inFlightStreamingMsg = null;
        job.baseMessages = [];

        recordSessionCompletion(currentChatId);

        const cleanPreview = (asstMsg.content || "")
          .replace(/<!--[\s\S]*?-->/g, "")
          .replace(/\[\^(\d+)\]/g, "")
          .trim();
        sendSystemNotification({
          category: "responses",
          titleKey: "notify.editCompleteTitle",
          title: "NotbookLM: Edit Completed",
          body: cleanPreview,
          bodyKey: "notify.editCompleteBody",
        });

        const deleteProposal = parseChatDeleteProposal(asstMsg.content, currentChatId);
        if (deleteProposal) onDeleteProposal?.(deleteProposal);
      }
    });
    controller.signal.addEventListener("abort", () => smoother.stop(), { once: true });

    try {
      completion.start();
      await repairUnavailableChatModel(backendUrl, currentChatId, controller.signal);
      const res = await fetch(`${backendUrl}/chats/${currentChatId}/edit_message_stream`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          message_index: messageIndex,
          message: newContent,
          source_snapshot: sourceSnapshot.map((source) => ({
            doc_id: source.docId,
            title: source.title ?? null,
            filename: source.filename,
          })),
        }),
        signal: controller.signal
      });

      await consumeSSEStream(res, (data: any) => {
        if (data.type === "status") {
          const statusText = data.text || data.data;
          if (statusText) {
            job.status = statusText;
            if (activeChatIdRef.current === currentChatId) {
              setActiveStatus(statusText);
            }
          }
        } else if (data.type === "clear_delta" || data.type === "reset_stream") {
          smoother.reset("");
        } else if (data.type === "delta") {
          const chunkText = data.text ?? data.data ?? "";
          if (chunkText) {
            smoother.pushDelta(chunkText);
          }
        } else if (data.type === "done") {
          latestAsstMsg = data.message || { role: "assistant", content: data.data || "", created_at: new Date().toISOString() };
          smoother.finish();
        } else if (data.type === "source_renamed") {
          const rename = parseSourceRenameEvent(data, currentChatId);
          if (rename) onSourceRenamed?.(rename);
        } else if (data.type === "error") {
          smoother.stop();
          const errorMsg = data.message || { role: "assistant", content: `⚠️ ${data.data || "Error processing request"}`, created_at: new Date().toISOString() };
          if (activeChatIdRef.current === currentChatId) {
            updateMessagesList(prev => [...prev, errorMsg]);
          }
          sendSystemNotification({
            category: "responses",
            titleKey: "notify.errorTitle",
            title: "NotbookLM: An Error Occurred",
            body: data.data,
            bodyKey: "notify.editErrorBody",
          });
        }
      });
    } catch (err: any) {
      smoother.stop();
      if (err?.name === "AbortError") {
        console.log(`Edit request aborted for chat ${currentChatId}`);
      } else {
        console.error("Failed to edit message:", err);
        if (activeChatIdRef.current === currentChatId) {
          updateMessagesList(prev => [
            ...prev,
            { role: "assistant", content: "⚠️ Sorry, an error occurred while editing the message.", created_at: new Date().toISOString() }
          ]);
        }
      }
    } finally {
      if (job.controller === controller && (!latestAsstMsg || controller.signal.aborted)) {
        job.controller = null;
        job.status = null;
        if (activeChatIdRef.current === currentChatId) {
          setActiveStatus(null);
        }
      }
      if (!latestAsstMsg || controller.signal.aborted) {
        smoother.stop();
        job.isProcessing = false;
        job.inFlightUserMsg = null;
        job.inFlightStreamingMsg = null;
        job.baseMessages = [];
        useChatStore.getState().dismissSessionExecution(currentChatId);
        if (activeChatIdRef.current === currentChatId) {
          setIsLoading(false);
        }
      }
    }
  };

  const handleRegenerateMessage = async (messageIndex: number) => {
    const currentChatId = activeChatIdRef.current;
    // isLoading here is somewhat managed externally by UI check, but we enforce chat ID check
    if (!currentChatId) return;

    const job = getChatJob(currentChatId);
    if (job.isProcessing) return;

    job.isProcessing = true;
    job.status = "Regenerating response...";
    useChatStore.getState().setSessionExecution(currentChatId, {
      status: "running",
      startedAt: getTimestampNow(),
    });
    const assistantPlaceholder: ChatMessage = { role: "assistant", content: "", created_at: new Date().toISOString(), isStreaming: true };
    job.inFlightUserMsg = null;
    job.inFlightStreamingMsg = assistantPlaceholder;

    if (activeChatIdRef.current === currentChatId) {
      job.baseMessages = useChatStore.getState().messages.slice(0, messageIndex);
      setIsLoading(true);
      setActiveStatus(job.status);
      // Truncate all messages below the regenerating message and blank out target slot
      updateMessagesList(prev => {
        const next = prev.slice(0, messageIndex + 1);
        if (next[messageIndex]) {
          next[messageIndex] = {
            ...next[messageIndex],
            content: "",
            isStreaming: true,
          };
        }
        return next;
      });
    } else {
      job.baseMessages = job.lastCompletedMessages ? job.lastCompletedMessages.slice(0, messageIndex) : [];
    }

    const controller = new AbortController();
    job.controller = controller;

    bumpSessionToTop(currentChatId);

    let latestAsstMsg: any = null;
    const completion = createAnswerCompletionTracker(backendUrl, currentChatId);

    const smoother = createSmoothTextStreamer({
      onUpdate: (displayed) => {
        job.inFlightStreamingMsg = {
          role: "assistant",
          content: displayed,
          created_at: job.inFlightStreamingMsg?.created_at || new Date().toISOString(),
          isStreaming: true
        };
        if (activeChatIdRef.current === currentChatId) {
          updateMessagesList(prev => {
            const next = [...prev];
            const target = next[messageIndex];
            if (target && target.role === "assistant") {
              next[messageIndex] = { ...target, content: displayed, isStreaming: true };
            } else {
              next[messageIndex] = { role: "assistant", content: displayed, created_at: new Date().toISOString(), isStreaming: true };
            }
            return next;
          });
        }
      },
      onDone: () => {
        if (controller.signal.aborted || !latestAsstMsg) return;
        const asstMsg = latestAsstMsg || {
          role: "assistant",
          content: "",
          created_at: new Date().toISOString()
        };
        const finalizedAsst = completion.finish(asstMsg);
        if (job.controller === controller) job.controller = null;
        if (activeChatIdRef.current === currentChatId) {
          updateMessagesList(prev => {
            const next = prev.slice(0, messageIndex + 1);
            if (next[messageIndex]) {
              next[messageIndex] = finalizedAsst;
            } else {
              next.push(finalizedAsst);
            }
            return next;
          });
          setIsLoading(false);
          setActiveStatus(null);
        }
        job.lastCompletedMessages = [
          ...(job.baseMessages || []),
          finalizedAsst
        ];
        job.isProcessing = false;
        job.status = null;
        job.inFlightUserMsg = null;
        job.inFlightStreamingMsg = null;
        job.baseMessages = [];

        recordSessionCompletion(currentChatId);

        const deleteProposal = parseChatDeleteProposal(asstMsg.content, currentChatId);
        if (deleteProposal) onDeleteProposal?.(deleteProposal);

        const cleanPreview = (asstMsg.content || "")
          .replace(/<!--[\s\S]*?-->/g, "")
          .replace(/\[\^(\d+)\]/g, "")
          .trim();
        sendSystemNotification({
          category: "responses",
          titleKey: "notify.regenerateCompleteTitle",
          title: "NotbookLM: Regeneration Ready",
          body: cleanPreview,
          bodyKey: "notify.regenerateCompleteBody",
        });
      }
    });
    controller.signal.addEventListener("abort", () => smoother.stop(), { once: true });

    try {
      completion.start();
      await repairUnavailableChatModel(backendUrl, currentChatId, controller.signal);
      const res = await fetch(`${backendUrl}/chats/${currentChatId}/regenerate_stream`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          message_index: messageIndex
        }),
        signal: controller.signal
      });

      await consumeSSEStream(res, (data: any) => {
        if (data.type === "status") {
          const statusText = data.text || data.data;
          if (statusText) {
            job.status = statusText;
            if (activeChatIdRef.current === currentChatId) {
              setActiveStatus(statusText);
            }
          }
        } else if (data.type === "clear_delta" || data.type === "reset_stream") {
          smoother.reset("");
        } else if (data.type === "delta") {
          const chunkText = data.text ?? data.data ?? "";
          if (chunkText) {
            smoother.pushDelta(chunkText);
          }
        } else if (data.type === "done") {
          latestAsstMsg = data.message || {
            role: "assistant",
            content: data.data || "",
            variants: data.variants,
            active_variant_index: data.active_variant_index,
            created_at: new Date().toISOString()
          };
          smoother.finish();
        }
      });
    } catch (err: any) {
      smoother.stop();
      if (err?.name === "AbortError") {
        console.log(`Regenerate request aborted for chat ${currentChatId}`);
      } else {
        console.error("Failed to regenerate message:", err);
      }
    } finally {
      if (job.controller === controller && (!latestAsstMsg || controller.signal.aborted)) {
        job.controller = null;
        job.status = null;
        if (activeChatIdRef.current === currentChatId) {
          setActiveStatus(null);
        }
      }
      if (!latestAsstMsg || controller.signal.aborted) {
        smoother.stop();
        job.isProcessing = false;
        job.inFlightUserMsg = null;
        job.inFlightStreamingMsg = null;
        job.baseMessages = [];
        useChatStore.getState().dismissSessionExecution(currentChatId);
        if (activeChatIdRef.current === currentChatId) {
          setIsLoading(false);
        }
      }
    }
  };

  const handleSelectVariant = async (messageIndex: number, variantIndex: number) => {
    const currentChatId = activeChatIdRef.current;
    if (!currentChatId) return;

    updateMessagesList(prev => {
      const next = [...prev];
      const msg = { ...next[messageIndex] };
      if (msg.variants && msg.variants[variantIndex] !== undefined) {
        msg.active_variant_index = variantIndex;
        msg.content = msg.variants[variantIndex];
        next[messageIndex] = msg;
      }
      return next;
    });

    try {
      await fetch(`${backendUrl}/chats/${currentChatId}/select_variant`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          message_index: messageIndex,
          variant_index: variantIndex
        })
      });
    } catch (e) {
      console.error("Failed to persist selected variant:", e);
    }
  };

  return {
    getChatJob,
    handleStopGeneration,
    handleRemoveQueuedPrompt,
    handlePromoteQueuedPrompt,
    handleSendMessage,
    handleEditMessage,
    handleRegenerateMessage,
    handleSelectVariant
  };
}
