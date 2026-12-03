// @vitest-environment jsdom

import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Composer } from "@bitsentry-ce/components/chat/Composer";
import type { ComposerRemediationFlow } from "@bitsentry-ce/components/chat/RemediationQuestionPanel";
import type { ComposerCustomerReportIntake } from "@bitsentry-ce/components/chat/useCustomerReportIntake";
import { resolveCitationRange } from "@bitsentry-ce/components/chat/citationDom";
import type { AssistantCitation } from "@bitsentry-ce/core/features/chat/citations";
import { spyOnTranslation } from "../helpers/spyOnTranslation";

spyOnTranslation((key) => key);

beforeAll(() => {
  const rect = { x: 0, y: 0, top: 10, left: 10, bottom: 20, right: 100, width: 90, height: 10, toJSON: () => ({}) };
  Range.prototype.getClientRects = () => Object.assign([rect], { item: (index: number) => index === 0 ? rect : null });
  Range.prototype.getBoundingClientRect = () => rect as DOMRect;
});

const citation: AssistantCitation = {
  sourceId: "iteration-1:text", threadId: "incident-1", text: "nginx is out of workers", prefix: "The cause: ", suffix: ".", start: 11, end: 31, comment: undefined,
};

type Mode = "none" | "question" | "remediation" | "remediation-input";

function remediationForMode(mode: Mode, remediation: ComposerRemediationFlow): ComposerRemediationFlow | undefined {
  if (mode !== "remediation" && mode !== "remediation-input") return undefined;
  if (mode === "remediation") return remediation;
  return { ...remediation, input: { value: "worker", placeholder: "Hostname", onChange: () => undefined } };
}

function setup() {
  document.body.innerHTML = `<div data-citation-source="iteration-1:text"><p>The cause: nginx is out of workers.</p></div>`;
  const source = document.querySelector<HTMLElement>("[data-citation-source]");
  if (source === null) throw new Error("Citation source is missing");
  const range = resolveCitationRange(source, citation);
  if (range === null) throw new Error("Citation range is missing");
  const onCitationCommentChange = vi.fn();
  const onOpenChange = vi.fn();
  const onSend = vi.fn();
  const submit = vi.fn();
  const run = vi.fn();
  const textareaRef = React.createRef<HTMLTextAreaElement>();
  const question: ComposerCustomerReportIntake = {
    question: { key: "reportText", title: "Question", multiline: false, options: [] },
    editing: false, selected: undefined, select: vi.fn(), answerText: "Answer", setAnswerText: vi.fn(), error: null,
    submitting: false, canSubmit: true, submit, dismiss: vi.fn(),
  };
  const remediation: ComposerRemediationFlow = {
    open: true, close: vi.fn(), resume: vi.fn(), status: { tone: "neutral", label: "Needs input" }, context: [], options: [], select: vi.fn(), submitting: false,
    primary: { label: "Run fix", run },
  };
  const composer = (mode: Mode) => <QueryClientProvider client={new QueryClient()}>
    <Composer
      prompt="Check the host" onPromptChange={vi.fn()} onSend={onSend} onCancel={vi.fn()} isProcessing={false} isBlocked={false} isArchived={false}
      composerImages={[]} onRemoveImage={vi.fn()} onPickImages={vi.fn()} onPickFiles={vi.fn()} onImageFilesSelected={vi.fn()} onPaste={vi.fn()}
      textareaRef={textareaRef} imageInputRef={React.createRef<HTMLInputElement>()} fileInputRef={React.createRef<HTMLInputElement>()}
      selectedProviderKey={null} selectedModelId="" onSelectProvider={vi.fn()} onSelectModel={vi.fn()} configuredProviderKeys={[]} providerConfigs={{}}
      selectedModelCapability={undefined} thinkingEnabled={false} onThinkingToggle={vi.fn()}
      citations={[citation]} onRemoveCitation={vi.fn()} onCitationCommentChange={onCitationCommentChange}
      citationCommentEditor={() => ({ open: true, onOpenChange, onCancel: vi.fn(), sourceAnchor: { source, range, viewport: document.body } })}
      customerReportIntake={mode === "question" ? question : undefined}
      remediationFlow={remediationForMode(mode, remediation)}
    />
  </QueryClientProvider>;
  const view = render(composer("none"));
  fireEvent.change(screen.getByPlaceholderText("common.chat.citations.commentPlaceholder"), { target: { value: "Which host?" } });
  return { view, composer, onCitationCommentChange, onOpenChange, onSend, submit, run, textareaRef };
}

function promptTextarea(result: ReturnType<typeof setup>): HTMLTextAreaElement {
  const textarea = result.textareaRef.current;
  if (textarea === null) throw new Error("Composer textarea is missing");
  return textarea;
}

function expectCommitted(result: ReturnType<typeof setup>) {
  expect(result.onCitationCommentChange).toHaveBeenCalledWith(0, "Which host?");
  expect(result.onOpenChange).toHaveBeenCalledWith(false);
}

afterEach(cleanup);

describe("quote-anchored citation drafts on submit", () => {
  it("commits on question Submit", () => {
    const result = setup();
    result.view.rerender(result.composer("question"));

    fireEvent.click(screen.getByRole("button", { name: "common.incidents.customerReport.submit" }));

    expectCommitted(result);
    expect(result.submit).toHaveBeenCalled();
  });

  it("commits on a remediation button click", () => {
    const result = setup();
    result.view.rerender(result.composer("remediation"));

    fireEvent.click(screen.getByRole("button", { name: "Run fix" }));

    expectCommitted(result);
    expect(result.run).toHaveBeenCalled();
  });

  it("commits on remediation Enter from the document", () => {
    const result = setup();
    result.view.rerender(result.composer("remediation"));

    fireEvent.keyDown(document.body, { key: "Enter" });

    expectCommitted(result);
    expect(result.run).toHaveBeenCalled();
  });

  it("commits on remediation Enter from the textarea", () => {
    const result = setup();
    result.view.rerender(result.composer("remediation-input"));

    fireEvent.keyDown(promptTextarea(result), { key: "Enter" });

    expectCommitted(result);
    expect(result.run).toHaveBeenCalled();
  });

  it("commits on Send", () => {
    const result = setup();

    fireEvent.keyDown(promptTextarea(result), { key: "Enter" });

    expectCommitted(result);
    expect(result.onSend).toHaveBeenCalled();
  });
});
