// @vitest-environment jsdom

import React, { useState } from "react";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Composer } from "@bitsentry-ce/components/chat/Composer";
import type { ComposerRemediationFlow } from "@bitsentry-ce/components/chat/RemediationQuestionPanel";
import { spyOnTranslation } from "./helpers/spyOnTranslation";

spyOnTranslation((key) => key);

const queryClient = new QueryClient();
afterEach(() => {
  cleanup();
  queryClient.clear();
});
// jsdom has no layout, so it has no scrollIntoView.
Element.prototype.scrollIntoView = () => undefined;

/** What a step shows, given the controls the host page gives it. */
type Step = (page: { next: () => void; selected: number | undefined; text: string; setText: (text: string) => void }) => Partial<ComposerRemediationFlow>;

/** A host page with its own steps: the primary button moves to the next step, as the Dashboard's flow does. */
function Page({ steps }: { steps: Step[] }) {
  const [index, setIndex] = useState(0);
  const [open, setOpen] = useState(true);
  const [selected, setSelected] = useState<number | undefined>(undefined);
  const [text, setText] = useState("");
  const next = () => { setIndex((value) => value + 1); setSelected(undefined); setText(""); };
  const flow: ComposerRemediationFlow = {
    open,
    close: () => { setOpen(false); },
    resume: () => { setOpen(true); },
    status: { tone: "neutral", label: "Needs input" },
    context: ["CVE-2026-66485", "cpio 2.15+dfsg-1ubuntu2 → 2.15+dfsg-1ubuntu2.1"],
    options: [],
    selected,
    select: setSelected,
    submitting: false,
    ...steps[index]({ next, selected, text, setText }),
  };
  return (
    <QueryClientProvider client={queryClient}>
    <Composer
      prompt=""
      onPromptChange={vi.fn()}
      onSend={vi.fn()}
      onCancel={vi.fn()}
      isProcessing={false}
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
      selectedProviderKey={null}
      selectedModelId=""
      onSelectProvider={vi.fn()}
      onSelectModel={vi.fn()}
      configuredProviderKeys={[]}
      providerConfigs={{}}
      selectedModelCapability={undefined}
      thinkingEnabled={false}
      onThinkingToggle={vi.fn()}
      remediationFlow={flow}
    />
    </QueryClientProvider>
  );
}

const connectionStep: Step = ({ next, selected }) => ({
  step: { index: 1, total: 3 },
  question: "Which SSH connection should run the fix?",
  options: [
    { label: "Bitsentry Biznet Gio", hint: "ubuntu@103.89.5.97" },
    { label: "Sandbox Worker", hint: "dev@129.212.227.169" },
    { label: "New SSH connection" },
  ],
  primary: { label: "Next", disabled: selected === undefined, run: next },
});

const hostnameStep: Step = ({ next, selected, text, setText }) => ({
  step: { index: 2, total: 3 },
  question: "Which hostname must the server report before the fix runs?",
  options: [{ label: "bitsentry-sandbox", hint: "Wazuh agent 003" }],
  input: { value: text, placeholder: "Expected hostname", onChange: setText },
  back: vi.fn(),
  primary: { label: "Next", disabled: selected === undefined && text.trim() === "", run: next },
});

const reviewStep: Step = ({ next }) => ({
  step: { index: 3, total: 3 },
  question: "Create the approval request?",
  primary: { label: "Create approval request", run: next },
});

const pressed = () => screen.queryAllByRole("button", { pressed: true }).map((element) => element.textContent);

describe("CVE remediation in the composer", () => {
  it("keeps document keys scoped to the composer that owns the event target", () => {
    render(<><Page steps={[connectionStep]} /><Page steps={[connectionStep]} /></>);
    const regions = screen.getAllByRole("region", { name: /common.incidents.remediation.title:/ });

    const [first, second] = regions;
    if (first === undefined || second === undefined) throw new Error("Both remediation regions must be mounted");
    fireEvent.keyDown(first, { key: "2" });

    expect(within(first).queryAllByRole("button", { pressed: true })).toHaveLength(1);
    expect(within(second).queryAllByRole("button", { pressed: true })).toHaveLength(0);
  });

  it("keeps typed digits in the text area and sends the typed answer with Enter", () => {
    render(<Page steps={[hostnameStep, reviewStep]} />);
    const field = screen.getByPlaceholderText("Expected hostname");

    fireEvent.keyDown(field, { key: "1" });
    fireEvent.change(field, { target: { value: "vps-948ecff0" } });
    expect(pressed()).toEqual([]);
    fireEvent.keyDown(field, { key: "Enter" });

    expect(screen.getByText("Create the approval request?")).toBeTruthy();
  });
});
