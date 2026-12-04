// @vitest-environment jsdom

import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Composer, type ComposerProps } from "@bitsentry-ce/components/chat/Composer";
import { createComposerQueueEditor, EMPTY_SESSION_QUEUE } from "@bitsentry-ce/components/chat/useComposerQueue";
import type { ComposerQueue } from "@bitsentry-ce/components/chat/QueuedMessagesPanel";
import type { AssistantCitation } from "@bitsentry-ce/core/features/chat/citations";
import { initI18nForTests } from "../helpers/initI18nForTests";

initI18nForTests();

afterEach(() => {
  cleanup();
});

function queueWith(overrides: Partial<ComposerQueue> = {}): ComposerQueue {
  return {
    messages: [
      { id: "q-1", text: "Then check memory.", queuedAt: "2026-10-19T00:00:00.000Z" },
      { id: "q-2", text: "Then check load.", queuedAt: "2026-10-19T00:00:01.000Z" },
    ],
    held: false,
    canSteer: true,
    isRunning: true,
    editingId: null,
    onEdit: vi.fn(),
    onCancelEdit: vi.fn(),
    onRemove: vi.fn(async () => {}),
    onSteer: vi.fn(async () => {}),
    onReorder: vi.fn(async () => {}),
    ...overrides,
  };
}

function renderComposer(props: Partial<ComposerProps>) {
  const onSend = vi.fn();
  const onCancel = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient()}>
    <Composer
      prompt=""
      onPromptChange={vi.fn()}
      onSend={onSend}
      onCancel={onCancel}
      isProcessing
      isBlocked={false}
      isArchived={false}
      composerImages={[]}
      onRemoveImage={vi.fn()}
      onPickImages={vi.fn()}
      onPickFiles={vi.fn()}
      onImageFilesSelected={vi.fn()}
      onPaste={vi.fn()}
      imageInputRef={React.createRef<HTMLInputElement>()}
      fileInputRef={React.createRef<HTMLInputElement>()}
      selectedProviderKey="anthropic"
      selectedModelId="claude-test"
      onSelectProvider={vi.fn()}
      onSelectModel={vi.fn()}
      configuredProviderKeys={["anthropic"]}
      providerConfigs={{}}
      selectedModelCapability={undefined}
      thinkingEnabled={false}
      onThinkingToggle={vi.fn()}
      threadStatus="streaming"
      {...props}
    />
    </QueryClientProvider>,
  );
  return { onSend, onCancel, textarea: screen.getByRole("textbox") };
}

describe("Composer while the agent runs", () => {
  it("exposes the textarea through a host ref", () => {
    const textareaRef = React.createRef<HTMLTextAreaElement>();
    const { textarea } = renderComposer({ textareaRef });

    expect(textareaRef.current).toBe(textarea);
  });

  it("keeps the text box open and offers stop until something is typed", () => {
    const { onCancel, textarea } = renderComposer({});

    expect((textarea as HTMLTextAreaElement).disabled).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Stop generation" }));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("queues on Enter and steers on Ctrl/⌘+Enter", () => {
    const { onSend, textarea } = renderComposer({ prompt: "Focus on nginx.", queue: queueWith() });

    expect(screen.getByRole("button", { name: "Queue message" })).toBeTruthy();
    fireEvent.keyDown(textarea, { key: "Enter" });
    fireEvent.keyDown(textarea, { key: "Enter", ctrlKey: true });

    expect(onSend.mock.calls.map(([options]) => (options as { delivery?: string }).delivery)).toEqual(["queue", "steer"]);
  });

  it("queues on Ctrl/⌘+Enter too when the turn cannot take a steer", () => {
    const { onSend, textarea } = renderComposer({ prompt: "Only the last hour.", queue: queueWith({ canSteer: false }) });

    fireEvent.keyDown(textarea, { key: "Enter", metaKey: true });

    expect(onSend).toHaveBeenCalledWith(expect.objectContaining({ delivery: "queue" }));
    const steerButtons = screen.getAllByRole("button", { name: "Steer" }) as HTMLButtonElement[];
    expect(steerButtons.every((button) => button.disabled)).toBe(true);
  });

  it("edits the last queued message with Alt+↑ and removes a queued message", () => {
    const queue = queueWith();
    const { textarea } = renderComposer({ queue });

    fireEvent.keyDown(textarea, { key: "ArrowUp", altKey: true });
    expect(queue.onEdit).toHaveBeenCalledWith(expect.objectContaining({ id: "q-2" }));

    fireEvent.click(screen.getAllByRole("button", { name: "Remove queued message" })[0]);
    expect(queue.onRemove).toHaveBeenCalledWith("q-1");
  });

  it("saves an edited queued message instead of sending a new one", () => {
    const { onSend, textarea } = renderComposer({ prompt: "Then check swap.", queue: queueWith({ editingId: "q-2" }) });

    expect(screen.getByRole("button", { name: "Update queued message" })).toBeTruthy();
    fireEvent.keyDown(textarea, { key: "Enter" });

    expect(onSend).toHaveBeenCalledWith(expect.objectContaining({ delivery: undefined }));
  });
});

describe("Composer after a stop", () => {
  it("offers to resume a held queue", () => {
    const onResumeQueue = vi.fn();
    renderComposer({
      isProcessing: false,
      threadStatus: "cancelled",
      queue: queueWith({ held: true, isRunning: false }),
      onResumeQueue,
    });

    fireEvent.click(screen.getByRole("button", { name: "Resume thread" }));
    expect(onResumeQueue).toHaveBeenCalledTimes(1);
  });
});

describe("Composer message length", () => {
  // A Chinese quote takes nine characters per character once URL-encoded in its citation link.
  const longQuote = (sourceId: string): AssistantCitation => ({
    threadId: "incident-1",
    sourceId,
    text: "磁盘空间不足".repeat(330),
    comment: "请检查日志".repeat(400),
    start: 0,
    end: 1980,
    prefix: "",
    suffix: "",
  });

  it("refuses to send a message the IPC limit would reject, and says why", () => {
    const { onSend, textarea } = renderComposer({ isProcessing: false, threadStatus: "idle", prompt: "Why?", citations: [longQuote("i1:text"), longQuote("i2:text")] });

    expect(screen.getByRole("alert").textContent).toBe("This message is too long to send. Remove a quote or shorten the text.");
    expect((screen.getByRole("button", { name: "Send message" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(onSend).not.toHaveBeenCalled();
  });

  it("sends a message with a long quote that fits", () => {
    const { onSend, textarea } = renderComposer({ isProcessing: false, threadStatus: "idle", prompt: "Why?", citations: [longQuote("i1:text")] });

    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(onSend).toHaveBeenCalledTimes(1);
  });
});

describe("a queued message being edited when the agent consumes it", () => {
  it("restores the original draft only for the session that consumed the edit", () => {
    const editor = createComposerQueueEditor();
    const original = { prompt: "Check disk usage next.", images: [] };
    const restore = vi.fn();
    editor.start("q-1", "one", original, restore);
    editor.receive("two", EMPTY_SESSION_QUEUE);
    expect(restore).not.toHaveBeenCalled();
    editor.receive("one", EMPTY_SESSION_QUEUE);
    expect(restore).toHaveBeenCalledWith(original);
    expect(editor.getSnapshot()).toBeNull();
    editor.start("q-2", "one", { prompt: "", images: [] }, restore);
    editor.receive("one", EMPTY_SESSION_QUEUE);
    expect(restore).toHaveBeenCalledTimes(1);
    expect(editor.getSnapshot()).toBeNull();
  });

  it("keeps each session's own draft when switching edits", () => {
    const editor = createComposerQueueEditor();
    const first = { prompt: "First draft", images: [] };
    const second = { prompt: "Second draft", images: [] };
    const restoreFirst = vi.fn();
    const restoreSecond = vi.fn();
    editor.start("q-1", "one", first, restoreFirst);
    editor.start("q-2", "two", second, restoreSecond);
    editor.cancel();
    expect(restoreFirst).toHaveBeenCalledWith(first);
    expect(restoreSecond).toHaveBeenCalledWith(second);
  });
});
