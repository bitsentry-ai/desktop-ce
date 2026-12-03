import "@bitsentry-ce/components/desktop/desktop-index.css";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RunbookEditorHeader } from "@bitsentry-ce/components/desktop/runbook/RunbookEditorHeader";
import type { RunbookRecord } from "@bitsentry-ce/components/services";
import { TooltipProvider } from "@bitsentry-ce/components/ui/tooltip";

const runbook: RunbookRecord = { id: "runbook-1", title: "Short", description: "Short", revisionNumber: 1, actions: [], createdAt: "2026-08-13T00:00:00.000Z", updatedAt: "2026-08-13T00:00:00.000Z" };
const translations = new Map(Object.entries({ "runbooks.runbook.runbookTitle": "Runbook title", "runbooks.runbook.addADescription": "Description" }));
const t = (key: string) => translations.get(key) ?? key;
const nextFrame = () => new Promise<void>((resolve) => { requestAnimationFrame(() => { resolve(); }); });

afterEach(cleanup);

describe("runbook editor header in Chromium", () => {
  it("grows the title and description when their values change from outside", async () => {
    const props = {
      metaIssues: { titleIssue: null, descriptionIssue: null }, currentTimeoutMinutes: 30, currentTimeoutLabel: "30m", idleTimeoutPresets: [{ value: 30, label: "30m" }],
      onTitleChange: vi.fn(), onTitleBlur: vi.fn(), onDescriptionChange: vi.fn(), onDescriptionBlur: vi.fn(), onIdleTimeoutChange: vi.fn(),
      onExport: vi.fn(), onOpenResults: vi.fn(), onRun: vi.fn(), onDelete: vi.fn(), onCreateRunbook: vi.fn(), t,
    };
    const view = (value: RunbookRecord) => <TooltipProvider><RunbookEditorHeader {...props} runbook={value} /></TooltipProvider>;
    const { rerender } = render(view(runbook));
    await act(nextFrame);
    const title = screen.getByRole("textbox", { name: "Runbook title" });
    const description = screen.getByRole("textbox", { name: "Description" });
    await act(async () => { description.focus(); await nextFrame(); });
    const titleHeight = title.offsetHeight;
    const descriptionHeight = description.offsetHeight;

    rerender(view({ ...runbook, title: "A long externally loaded title that wraps across the editor ".repeat(8), description: "One\nTwo\nThree\nFour\nFive\nSix" }));
    await act(nextFrame);

    expect(screen.getByRole("textbox", { name: "Runbook title" })).toBe(title);
    expect(screen.getByRole("textbox", { name: "Description" })).toBe(description);
    expect(title.offsetHeight).toBeGreaterThan(titleHeight);
    expect(description.offsetHeight).toBeGreaterThan(descriptionHeight);
  });
});
