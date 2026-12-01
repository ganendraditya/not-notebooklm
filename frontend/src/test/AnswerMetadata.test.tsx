import { act, render, renderHook, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AnswerMetadataFooter } from "@/components/chat/AnswerMetadataFooter";
import { createAnswerCompletionTracker, formatAnswerDuration } from "@/lib/answerMetadata";
import { useChatStream } from "@/hooks/chat/useChatStream";
import { type ChatMessage, useChatStore } from "@/stores/chatStore";
import en from "@/lib/i18n/locales/en.json";

vi.mock("@/lib/i18n", () => ({ useTranslation: () => ({ t: (key: string) => en[key as keyof typeof en] ?? key }) }));
vi.mock("@/lib/notifications", () => ({ sendSystemNotification: vi.fn() }));

const generation = {
  id: "fixture-generation", variant_index: 0, selected_model: "fixture-model-a",
  duration_ms: null, completed_at: null,
};
const answer: ChatMessage = {
  role: "assistant", content: "Synthetic answer", created_at: "2026-11-04T00:00:00Z",
  generations: [{ ...generation, duration_ms: 65000, completed_at: "2026-11-04T07:03:12Z" }],
};

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("answer metadata footer", () => {
  it("renders only model, duration, and device-local completion time", () => {
    render(<AnswerMetadataFooter message={answer} />);
    expect(screen.getByText("fixture-model-a")).toHaveAttribute("title", en["chat.selectedModelHint"]);
    expect(screen.getByText("1m 5s")).toBeVisible();
    const time = document.querySelector("time")!;
    expect(time).toHaveAttribute("datetime", "2026-11-04T07:03:12Z");
    expect(time.textContent).toBe(new Date("2026-11-04T07:03:12Z").toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" }));
    expect(time.getAttribute("aria-label")).toBe(new Date("2026-11-04T07:03:12Z").toLocaleString(undefined, { dateStyle: "medium", timeStyle: "long" }));
    expect(document.querySelectorAll("button, a, svg")).toHaveLength(0);
  });

  it.each([
    { ...answer, role: "user" as const }, { ...answer, isStreaming: true },
    { ...answer, generations: undefined }, { ...answer, active_variant_index: 1 },
    { ...answer, generations: [generation] },
    { ...answer, generations: [{ ...generation, completed_at: "invalid", duration_ms: 100 }] },
    { ...answer, generations: [{ ...answer.generations![0], duration_ms: -1 }] },
  ])("omits unavailable, incomplete, or inapplicable metadata %#", (message) => {
    const { container } = render(<AnswerMetadataFooter message={message} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("switches metadata with the answer variant rather than the global model", () => {
    const message = { ...answer, generations: [...answer.generations!, { ...answer.generations![0], id: "second", variant_index: 1, selected_model: "fixture-model-b" }] };
    const { rerender } = render(<AnswerMetadataFooter message={message} />);
    expect(screen.getByText("fixture-model-a")).toBeVisible();
    rerender(<AnswerMetadataFooter message={{ ...message, active_variant_index: 1 }} />);
    expect(screen.queryByText("fixture-model-a")).not.toBeInTheDocument();
    expect(screen.getByText("fixture-model-b")).toBeVisible();
  });

  it.each([[0, "<1s"], [1000, "1s"], [60000, "1m"], [3600000, "1h"], [3661000, "1h 1m 1s"]])("formats %i milliseconds", (ms, text) => {
    expect(formatAnswerDuration(ms as number)).toBe(text);
  });
});

describe("browser completion tracking", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date("2026-11-04T07:00:00Z")); });

  it("excludes queue time, uses monotonic duration, and sends one immutable observation", () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("{}"));
    vi.stubGlobal("fetch", fetchMock);
    const tracker = createAnswerCompletionTracker("http://fixture", "one");
    vi.advanceTimersByTime(30000);
    tracker.start();
    vi.advanceTimersByTime(1700);
    vi.setSystemTime(new Date("2026-11-04T08:00:00Z"));
    const output = tracker.finish({ ...answer, generations: [generation] });
    expect(output.generations![0]).toMatchObject({ duration_ms: 1700, completed_at: "2026-11-04T08:00:00.000Z" });
    tracker.finish(output);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).duration_ms).toBe(1700);
  });

  it("retries a transient persistence failure without changing captured timing", async () => {
    const fetchMock = vi.fn().mockRejectedValueOnce(new TypeError("offline")).mockResolvedValue(new Response("{}"));
    vi.stubGlobal("fetch", fetchMock);
    const tracker = createAnswerCompletionTracker("http://fixture", "one");
    tracker.start();
    vi.advanceTimersByTime(250);
    tracker.finish({ ...answer, generations: [generation] });
    await Promise.resolve();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][1].body).toBe(fetchMock.mock.calls[0][1].body);
  });

  it("keeps local timing honest if persistence fails and does not fabricate legacy metadata", async () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fetchMock = vi.fn().mockResolvedValue(new Response("{}", { status: 404 }));
    vi.stubGlobal("fetch", fetchMock);
    const tracker = createAnswerCompletionTracker("http://fixture", "one");
    tracker.start();
    expect(tracker.finish({ ...answer, generations: undefined }).generations).toBeUndefined();
    const result = tracker.finish({ ...answer, generations: [generation] });
    expect(result.generations![0].duration_ms).toBe(0);
    await Promise.resolve();
    expect(warning).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

function mountStream() {
  const activeRef = { current: "one" as string | null };
  useChatStore.setState({ messages: [{ role: "user", content: "Prompt", created_at: "2026-11-04" }, answer], sessionExecutions: {} });
  const { result } = renderHook(() => useChatStream(
    "http://fixture", activeRef, useChatStore.getState().messages, useChatStore.getState().setMessages,
    vi.fn(), vi.fn(), vi.fn(), vi.fn(), vi.fn(), useChatStore.getState().updateMessagesList,
    { current: vi.fn().mockResolvedValue("one") },
  ));
  return { result, activeRef };
}

function sse(events: object[]) {
  return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""));
}

describe("completion through chat stream operations", () => {
  beforeEach(() => { vi.useFakeTimers(); });

  it.each(["send", "edit", "regenerate"] as const)("captures HTTP waiting and smoothing for %s", async (operation) => {
    const fetchMock = vi.fn().mockImplementation((url: string) => url.endsWith("/completion")
      ? Promise.resolve(new Response("{}"))
      : new Promise(resolve => setTimeout(() => resolve(sse([
        { type: "delta", text: "Synthetic answer" },
        { type: "done", message: { ...answer, generations: [generation] } },
      ])), 1250)));
    vi.stubGlobal("fetch", fetchMock);
    const { result } = mountStream();
    let pending: Promise<void>;
    await act(async () => {
      pending = operation === "send" ? result.current.handleSendMessage("Prompt") : operation === "edit" ? result.current.handleEditMessage(0, "Edit") : result.current.handleRegenerateMessage(1);
      await vi.advanceTimersByTimeAsync(1250);
      await pending;
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(useChatStore.getState().messages.at(-1)!.isStreaming).toBe(true);
    await act(async () => { await vi.runAllTimersAsync(); });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const completed = useChatStore.getState().messages.at(-1)!;
    expect(completed.generations![0].selected_model).toBe("fixture-model-a");
    expect(completed.generations![0].duration_ms).toBeGreaterThan(1250);
    expect(completed.isStreaming).toBe(false);
  });

  it("does not acknowledge a stopped answer even after the server done event", async () => {
    const fetchMock = vi.fn().mockResolvedValue(sse([
      { type: "delta", text: "Synthetic answer waiting to finish rendering" },
      { type: "done", message: { ...answer, generations: [generation] } },
    ]));
    vi.stubGlobal("fetch", fetchMock);
    const { result } = mountStream();
    await act(async () => { await result.current.handleSendMessage("Prompt"); });
    act(() => result.current.handleStopGeneration());
    await act(async () => { await vi.runAllTimersAsync(); });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(useChatStore.getState().messages.at(-1)!.generations).toBeUndefined();
  });

  it.each(["error", "truncated"])("does not invent completion for %s streams", async (kind) => {
    const events = [{ type: "delta", text: "Partial answer" }];
    if (kind === "error") events.push({ type: "error", text: "Synthetic failure" });
    const fetchMock = vi.fn().mockResolvedValue(sse(events));
    vi.stubGlobal("fetch", fetchMock);
    const { result } = mountStream();
    await act(async () => { await result.current.handleSendMessage("Prompt"); await vi.runAllTimersAsync(); });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.current.getChatJob("one").isProcessing).toBe(false);
  });

  it("records the originating chat after switching to another chat", async () => {
    const fetchMock = vi.fn().mockImplementation((url: string) => Promise.resolve(url.endsWith("/completion") ? new Response("{}") : sse([
      { type: "delta", text: "Synthetic answer" }, { type: "done", message: { ...answer, generations: [generation] } },
    ])));
    vi.stubGlobal("fetch", fetchMock);
    const { result, activeRef } = mountStream();
    await act(async () => { await result.current.handleSendMessage("Prompt"); });
    activeRef.current = "two";
    useChatStore.getState().setMessages([]);
    await act(async () => { await vi.runAllTimersAsync(); });
    expect(useChatStore.getState().messages).toEqual([]);
    expect(fetchMock.mock.calls[1][0]).toContain("/chats/one/generations/");
    expect(result.current.getChatJob("one").lastCompletedMessages!.at(-1)!.generations![0].completed_at).not.toBeNull();
  });
});
