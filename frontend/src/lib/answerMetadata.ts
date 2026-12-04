import type { ChatMessage } from "@/stores/chatStore";

export function createAnswerCompletionTracker(backendUrl: string, chatId: string) {
  let startedAt: number | null = null;

  async function persistCompletion(generationId: string, body: string) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const response = await fetch(`${backendUrl}/chats/${encodeURIComponent(chatId)}/generations/${encodeURIComponent(generationId)}/completion`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body,
          keepalive: true,
          signal: AbortSignal.timeout(10000),
        });
        if (response.ok) return;
        if (response.status < 500) break;
      } catch {
        // Retry the same observation; a retry must never measure a later completion.
      }
    }
    console.warn("Answer timing could not be saved; it is available only in this session.");
  }

  return {
    start() { startedAt = performance.now(); },
    finish(message: ChatMessage): ChatMessage {
      const activeIndex = message.active_variant_index ?? 0;
      const generation = message.generations?.find(item => item.variant_index === activeIndex);
      if (startedAt === null || !generation || generation.completed_at) return { ...message, isStreaming: false };

      const completion = {
        duration_ms: Math.max(0, Math.round(performance.now() - startedAt)),
        completed_at: new Date().toISOString(),
      };
      startedAt = null;
      void persistCompletion(generation.id, JSON.stringify(completion));
      return {
        ...message,
        isStreaming: false,
        generations: message.generations?.map(item => item.id === generation.id ? { ...item, ...completion } : item),
      };
    },
  };
}

export function formatAnswerDuration(durationMs: number): string {
  const seconds = Math.round(durationMs / 1000);
  if (seconds < 1) return "<1s";
  const units = [
    seconds >= 3600 ? `${Math.floor(seconds / 3600)}h` : "",
    Math.floor((seconds % 3600) / 60) > 0 ? `${Math.floor((seconds % 3600) / 60)}m` : "",
    seconds % 60 ? `${seconds % 60}s` : "",
  ];
  return units.filter(Boolean).join(" ");
}
