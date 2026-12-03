// @vitest-environment jsdom

import React from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RemediationResumeChip, type ComposerRemediationFlow } from "@bitsentry-ce/components/chat/RemediationQuestionPanel";
import { installI18n, I18nProvider } from "@bitsentry-ce/i18n";

afterEach(() => {
  cleanup();
});

function flow(): ComposerRemediationFlow {
  return {
    open: false,
    close: vi.fn(),
    resume: vi.fn(),
    status: { tone: "neutral", label: "Needs input" },
    context: ["CVE-2026-1"],
    step: { index: 1, total: 3 },
    question: "Which SSH connection should run the fix?",
    options: [],
    select: vi.fn(),
    submitting: false,
  };
}

function renderChip(flow_: ComposerRemediationFlow, disabled: boolean) {
  const localeState = installI18n({ locale: "en-US", detectLocale: false });
  return render(
    <I18nProvider localeState={localeState}>
      <RemediationResumeChip flow={flow_} disabled={disabled} />
    </I18nProvider>,
  );
}

describe("the closed remediation row", () => {
  it("offers a green Resume and no blocked note while chat is available", () => {
    renderChip(flow(), false);
    const resume = screen.getByRole("button", { name: /Resume/ });
    expect((resume as HTMLButtonElement).disabled).toBe(false);
    expect(resume.className).toContain("bg-primary");
    expect(screen.queryByText("Resume once chat is available again.")).toBeNull();
  });

  it("says why Resume is unavailable and shows it as a neutral control while chat is blocked", () => {
    renderChip(flow(), true);
    const resume = screen.getByRole("button", { name: /Resume/ });
    expect((resume as HTMLButtonElement).disabled).toBe(true);
    expect(resume.className).not.toContain("bg-primary");
    expect(screen.getByText("Resume once chat is available again.")).toBeTruthy();
    expect(screen.getByText("Which SSH connection should run the fix?")).toBeTruthy();
  });
});
