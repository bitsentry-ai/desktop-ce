// @vitest-environment jsdom

import React from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ToolCard } from "@bitsentry-ce/components/chat/ToolCallCard";
import { I18nProvider } from "@bitsentry-ce/i18n";

afterEach(() => {
  cleanup();
});

describe("ToolCard progress", () => {
  it("shows the latest progress only while the tool runs", () => {
    const card = {
      toolCallId: "cve-evaluation-1",
      toolName: "evaluate_remediation",
      progress: "Checked 12 of 40 findings, 28 remaining, 1 retrying (14s)",
    };

    const { rerender } = render(
      <I18nProvider locale="en-US" detectLocale={false}>
        <ToolCard card={{ ...card, state: "running" }} messageId="message-1" />
      </I18nProvider>,
    );
    expect(screen.getByText(card.progress)).toBeTruthy();

    rerender(
      <I18nProvider locale="en-US" detectLocale={false}>
        <ToolCard card={{ ...card, state: "done" }} messageId="message-1" />
      </I18nProvider>,
    );
    expect(screen.queryByText(card.progress)).toBeNull();
  });
});
