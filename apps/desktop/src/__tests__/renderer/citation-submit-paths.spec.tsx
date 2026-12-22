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

type Submission = { by?: string; comment?: string };
type Mode = "none" | "question" | "remediation";

function setup(mode: Mode) {
  document.body.innerHTML = `<div data-citation-source="iteration-1:text"><p>The cause: nginx is out of workers.</p></div>`;
  const source = document.querySelector<HTMLElement>("[data-citation-source]");
  if (source === null) throw new Error("Citation source is missing");
  const range = resolveCitationRange(source, citation);
  if (range === null) throw new Error("Citation range is missing");
  let comment: string | undefined;
  const submitted: Submission = {};
  const submitBy = (by: string) => () => { Object.assign(submitted, { by, comment }); };
  const textareaRef = React.createRef<HTMLTextAreaElement>();
  const question: ComposerCustomerReportIntake = {
    question: { key: "reportText", title: "Question", multiline: false, options: [] },
    editing: false, selected: undefined, select: vi.fn(), answerText: "Answer", setAnswerText: vi.fn(), error: null,
    submitting: false, canSubmit: true, submit: submitBy("question"), dismiss: vi.fn(),
  };
  const remediation: ComposerRemediationFlow = {
    open: true, close: vi.fn(), resume: vi.fn(), status: { tone: "neutral", label: "Needs input" }, context: [], options: [], select: vi.fn(), submitting: false,
    primary: { label: "Run fix", run: submitBy("remediation") },
  };
  const composer = (current: Mode) => <QueryClientProvider client={new QueryClient()}>
    <Composer
      prompt="Check the host" onPromptChange={vi.fn()} onSend={submitBy("send")} onCancel={vi.fn()} isProcessing={false} isBlocked={false} isArchived={false}
      composerImages={[]} onRemoveImage={vi.fn()} onPickImages={vi.fn()} onPickFiles={vi.fn()} onImageFilesSelected={vi.fn()} onPaste={vi.fn()}
      textareaRef={textareaRef} imageInputRef={React.createRef<HTMLInputElement>()} fileInputRef={React.createRef<HTMLInputElement>()}
      selectedProviderKey={null} selectedModelId="" onSelectProvider={vi.fn()} onSelectModel={vi.fn()} configuredProviderKeys={[]} providerConfigs={{}}
      selectedModelCapability={undefined} thinkingEnabled={false} onThinkingToggle={vi.fn()}
      citations={[citation]} onRemoveCitation={vi.fn()} onCitationCommentChange={(_index, next) => { comment = next; }}
      citationCommentEditor={() => ({ open: true, onOpenChange: vi.fn(), onCancel: vi.fn(), sourceAnchor: { source, range, viewport: document.body } })}
      customerReportIntake={current === "question" ? question : undefined}
      remediationFlow={current === "remediation" ? remediation : undefined}
    />
  </QueryClientProvider>;
  const view = render(composer("none"));
  fireEvent.change(screen.getByPlaceholderText("common.chat.citations.commentPlaceholder"), { target: { value: "Which host?" } });
  view.rerender(composer(mode));
  return { submitted, textareaRef };
}

afterEach(cleanup);

describe("a half-typed quote comment on submit", () => {
  it("goes with the answer on question Submit", () => {
    const result = setup("question");

    fireEvent.click(screen.getByRole("button", { name: "common.incidents.customerReport.submit" }));

    expect(result.submitted).toEqual({ by: "question", comment: "Which host?" });
  });

  it("is kept on a remediation button click", () => {
    const result = setup("remediation");

    fireEvent.click(screen.getByRole("button", { name: "Run fix" }));

    expect(result.submitted).toEqual({ by: "remediation", comment: "Which host?" });
  });

  it("goes with the message on Send", () => {
    const result = setup("none");
    const textarea = result.textareaRef.current;
    if (textarea === null) throw new Error("Composer textarea is missing");

    fireEvent.keyDown(textarea, { key: "Enter" });

    expect(result.submitted).toEqual({ by: "send", comment: "Which host?" });
  });
});
