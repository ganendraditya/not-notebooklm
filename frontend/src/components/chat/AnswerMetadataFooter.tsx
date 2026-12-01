"use client";

import type { ChatMessage } from "@/stores/chatStore";
import { formatAnswerDuration } from "@/lib/answerMetadata";
import { useTranslation } from "@/lib/i18n";

export function AnswerMetadataFooter({ message }: { message: ChatMessage }) {
  const { t } = useTranslation();
  const generation = message.generations?.find(item => item.variant_index === (message.active_variant_index ?? 0));
  if (message.role !== "assistant" || message.isStreaming || !generation?.completed_at || generation.duration_ms === null) return null;
  const completed = new Date(generation.completed_at);
  if (!Number.isFinite(completed.getTime()) || !Number.isFinite(generation.duration_ms) || generation.duration_ms < 0) return null;
  const fullTime = completed.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "long" });

  return (
    <div role="group" aria-label={t("chat.answerMetadata")} className="mt-3 flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1 text-xs leading-relaxed text-app-text-muted">
      {generation.selected_model && <>
        <span title={t("chat.selectedModelHint")} className="min-w-0 [overflow-wrap:anywhere]">{generation.selected_model}</span>
        <span aria-hidden="true">·</span>
      </>}
      <span title={t("chat.durationHint")} className="whitespace-nowrap">{formatAnswerDuration(generation.duration_ms)}</span>
      <span aria-hidden="true">·</span>
      <time dateTime={generation.completed_at} title={fullTime} aria-label={fullTime} className="whitespace-nowrap">
        {completed.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}
      </time>
    </div>
  );
}
