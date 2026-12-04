// @vitest-environment jsdom

import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { RunbookExpandedActionCardShell } from "@bitsentry-ce/components/desktop/runbook/RunbookExpandedActionCard";

afterEach(cleanup);
Element.prototype.scrollIntoView = () => undefined;

it("exposes the runbook step title input through a host ref", () => {
  const titleInputRef = React.createRef<HTMLInputElement>();
  render(<RunbookExpandedActionCardShell
    action={{ id: "action-1", type: "shell", title: "Check disk", command: "df -h" }}
    index={0}
    expandedCardRef={React.createRef<HTMLDivElement>()}
    titleInputRef={titleInputRef}
    canSaveAction
    typeBadge={<span>Shell</span>}
    collapse={vi.fn()}
    onActionChange={vi.fn()}
    onDeleteAction={vi.fn()}
    onSaveAction={vi.fn()}
    t={(key) => key}
  >
    <span>Fields</span>
  </RunbookExpandedActionCardShell>);

  expect(titleInputRef.current).toBe(screen.getByDisplayValue("Check disk"));
});

it("focuses the same title node from the save-blocked reason", () => {
  const titleInputRef = React.createRef<HTMLInputElement>();
  render(<RunbookExpandedActionCardShell
    action={{ id: "action-1", type: "shell", title: "", command: "df -h" }}
    index={0}
    expandedCardRef={React.createRef<HTMLDivElement>()}
    titleInputRef={titleInputRef}
    canSaveAction={false}
    typeBadge={<span>Shell</span>}
    collapse={vi.fn()}
    onActionChange={vi.fn()}
    onDeleteAction={vi.fn()}
    onSaveAction={vi.fn()}
    t={(key) => key}
  >
    <span>Fields</span>
  </RunbookExpandedActionCardShell>);

  fireEvent.click(screen.getByTestId("runbook-save-blocked"));

  expect(document.activeElement).toBe(titleInputRef.current);
});
