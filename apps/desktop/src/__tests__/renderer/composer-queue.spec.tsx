// @vitest-environment jsdom

import React from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it } from "vitest";
import { Composer } from "@bitsentry-ce/components/chat/Composer";
import { createComposerQueueEditor, EMPTY_SESSION_QUEUE } from "@bitsentry-ce/components/chat/useComposerQueue";
import type { AssistantCitation } from "@bitsentry-ce/core/features/chat/citations";
import { initI18nForTests } from "../helpers/initI18nForTests";

initI18nForTests();

afterEach(() => {
  cleanup();
});

const noop = () => undefined;

function renderComposer(citations: AssistantCitation[]) {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Composer
        prompt="Why?"
        citations={citations}
        onPromptChange={noop}
        onSend={noop}
        onCancel={noop}
        isProcessing={false}
        isBlocked={false}
        isArchived={false}
        composerImages={[]}
        onRemoveImage={noop}
        onPickImages={noop}
        onPickFiles={noop}
        onImageFilesSelected={noop}
        onPaste={noop}
        imageInputRef={React.createRef<HTMLInputElement>()}
        fileInputRef={React.createRef<HTMLInputElement>()}
        selectedProviderKey="anthropic"
        selectedModelId="claude-test"
        onSelectProvider={noop}
        onSelectModel={noop}
        configuredProviderKeys={["anthropic"]}
        providerConfigs={{}}
        selectedModelCapability={undefined}
        thinkingEnabled={false}
        onThinkingToggle={noop}
        threadStatus="idle"
      />
    </QueryClientProvider>,
  );
}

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
    renderComposer([longQuote("i1:text"), longQuote("i2:text")]);

    expect(screen.getByRole("alert").textContent).toBe("This message is too long to send. Remove a quote or shorten the text.");
    expect((screen.getByRole("button", { name: "Send message" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("offers to send a message with a long quote that fits", () => {
    renderComposer([longQuote("i1:text")]);

    expect(screen.queryByRole("alert")).toBeNull();
    expect((screen.getByRole("button", { name: "Send message" }) as HTMLButtonElement).disabled).toBe(false);
  });
});

describe("a queued message being edited when the agent consumes it", () => {
  it("restores the original draft only for the session that consumed the edit", () => {
    const editor = createComposerQueueEditor();
    let prompt = "Queued text, edited";

    editor.start("q-1", "one", { prompt: "Check disk usage next.", images: [] }, (draft) => { prompt = draft.prompt; });
    editor.receive("two", EMPTY_SESSION_QUEUE);
    expect(prompt).toBe("Queued text, edited");
    editor.receive("one", EMPTY_SESSION_QUEUE);
    expect(prompt).toBe("Check disk usage next.");
  });

  it("keeps the edited text as the draft when there was no draft before", () => {
    const editor = createComposerQueueEditor();
    let prompt = "Queued text, edited";

    editor.start("q-2", "one", { prompt: "", images: [] }, (draft) => { prompt = draft.prompt; });
    editor.receive("one", EMPTY_SESSION_QUEUE);

    expect(prompt).toBe("Queued text, edited");
  });

  it("keeps each session's own draft when switching edits", () => {
    const editor = createComposerQueueEditor();
    const drafts = { one: "", two: "" };

    editor.start("q-1", "one", { prompt: "First draft", images: [] }, (draft) => { drafts.one = draft.prompt; });
    editor.start("q-2", "two", { prompt: "Second draft", images: [] }, (draft) => { drafts.two = draft.prompt; });
    editor.cancel();

    expect(drafts).toEqual({ one: "First draft", two: "Second draft" });
  });
});
