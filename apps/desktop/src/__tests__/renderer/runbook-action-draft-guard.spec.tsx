// @vitest-environment jsdom

import React, { useState } from "react";
import { createPortal } from "react-dom";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useRunbookActionEditorFlow } from "@bitsentry-ce/components/desktop/runbook/useRunbookActionEditorFlow";
import { saveBlockedReasonKey } from "@bitsentry-ce/components/desktop/runbook/actionDraftGuard";
import { readStoredStepDraft, writeStoredStepDraft } from "@bitsentry-ce/components/desktop/runbook/stepDraftStore";
import type { JsonInputObject } from "@bitsentry-ce/core/shared/json";
import type {
  RunbookActionRecord,
  RunbookRecord,
} from "@bitsentry-ce/components/services";

Element.prototype.scrollIntoView = () => undefined;

const saved: RunbookRecord = {
  id: "runbook-1",
  title: "Test runbook",
  description: "",
  revisionNumber: 1,
  actions: [{ id: "a", type: "shell", title: "Check disk", command: "df -h" }],
  createdAt: "2026-11-26T00:00:00.000Z",
  updatedAt: "2026-11-26T00:00:00.000Z",
};

function Harness({ onRender, onAnalytics }: { onRender?: () => void; onAnalytics?: (event: string, properties?: JsonInputObject) => void }) {
  onRender?.();
  const [catalogEditing, setEditing] = useState<RunbookRecord | null>(saved);
  const flow = useRunbookActionEditorFlow({
    activeRunbook: saved,
    activeEditingRunbook: catalogEditing,
    setEditingRunbook: setEditing,
    ipcInvoke: async <T,>() => saved as T,
    captureDesktopAnalyticsEvent: onAnalytics ?? (() => undefined),
    summarizeRunbookForTelemetry: () => ({}),
    summarizeRunbookActionForTelemetry: () => ({}),
    replaceRunbook: () => undefined,
    validErrorSourceIds: new Set(),
    validPluginActionIdsByPluginId: new Map(),
  });
  const { expandedCardRef, actionEditorRootRef, collapse } = flow;
  const editing = flow.editingRunbook ?? catalogEditing;
  const expanded: RunbookActionRecord | undefined = editing?.actions.find(
    (action) => action.id === flow.expandedId,
  );
  return (
    <div ref={actionEditorRootRef} onMouseDownCapture={flow.prepareActionEditor}>
      <nav data-testid="navbar-outside">Navbar outside</nav>
      {createPortal(<div data-testid="portal-outside">Portal outside</div>, document.body)}
      <div>
      <div data-testid="outside">outside</div>
      <button type="button" onClick={() => flow.handleAddActionAt(1)}>
        Add
      </button>
      <button type="button" onClick={() => flow.handleActionCardClick("a")}>
        Open saved
      </button>
      <p data-testid="state">
        {`${String(editing?.actions.length)} steps, open: ${flow.expandedId === null ? "none" : "one"}, dirty: ${String(flow.expandedDraftDirty)}, nudge: ${String(flow.unsavedNudge)}`}
      </p>
      {expanded !== undefined && (
        <div ref={expandedCardRef}>
          <input
            aria-label="Title"
            value={expanded.title}
            onChange={(event) =>
              flow.handleUpdateActionDraft({
                ...expanded,
                title: event.target.value,
              })
            }
          />
          <button type="button" onClick={collapse}>
            Discard
          </button>
        </div>
      )}
      </div>
    </div>
  );
}

async function clickOutside() {
  fireEvent.mouseDown(screen.getByTestId("outside"));
}

afterEach(() => {
  cleanup();
  sessionStorage.clear();
});

describe("open runbook step drafts on desktop", () => {
  it("keeps a typed login out of the browser storage", () => {
    const action = { ...saved.actions[0], pluginAuth: '{"token":"fake-secret-1"}' };
    writeStoredStepDraft(saved.id, { action, baseline: JSON.stringify(action), isNew: false, index: 0 });

    expect(JSON.stringify(Object.values(sessionStorage))).not.toContain("fake-secret-1");
    expect(readStoredStepDraft(saved.id)?.action).toEqual(action);
  });

  it("does not rerender for a mousedown inside the open step", () => {
    let renders = 0;
    render(<Harness onRender={() => { renders += 1; }} />);
    fireEvent.click(screen.getByText("Open saved"));
    const afterOpen = renders;

    fireEvent.mouseDown(screen.getByLabelText("Title"));

    expect(renders).toBe(afterOpen);
    expect(screen.getByTestId("state").textContent).toContain("open: one");
  });

  it("does not add document mousedown listeners when an open step rerenders", () => {
    render(<Harness />);
    fireEvent.click(screen.getByText("Open saved"));
    const addEventListener = vi.spyOn(document, "addEventListener");
    try {
      fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Check disks" } });

      expect(addEventListener.mock.calls.filter(([type]) => type === "mousedown")).toHaveLength(0);
    } finally {
      addEventListener.mockRestore();
    }
  });

  it("adds no document mousedown listeners across closed-step rerenders", () => {
    const addEventListener = vi.spyOn(document, "addEventListener");
    try {
      const view = render(<Harness />);
      view.rerender(<Harness />);
      view.rerender(<Harness />);

      fireEvent.mouseDown(screen.getByTestId("outside"));

      expect(addEventListener.mock.calls.filter(([type]) => type === "mousedown")).toHaveLength(0);
    } finally {
      addEventListener.mockRestore();
    }
  });

  it("keeps a new step with typed details when the user clicks away", async () => {
    render(<Harness />);
    fireEvent.click(screen.getByText("Add"));
    fireEvent.change(screen.getByLabelText("Title"), {
      target: { value: "Restart nginx" },
    });
    await clickOutside();
    expect(screen.getByTestId("state").textContent).toBe(
      "2 steps, open: one, dirty: true, nudge: 1",
    );
    expect((screen.getByLabelText("Title") as HTMLInputElement).value).toBe(
      "Restart nginx",
    );
  });

  it("closes an untouched new step on a click away", async () => {
    render(<Harness />);
    fireEvent.click(screen.getByText("Add"));
    await clickOutside();
    expect(screen.getByTestId("state").textContent).toBe(
      "1 steps, open: none, dirty: false, nudge: 0",
    );
  });

  it.each([false, true])("emits the abandoned draft analytics payload when a new step collapses (edited: %s)", async (edited) => {
    const events: Array<{ event: string; properties?: JsonInputObject }> = [];
    render(<Harness onAnalytics={(event, properties) => { events.push({ event, properties }); }} />);
    fireEvent.click(screen.getByText("Add"));
    if (edited) {
      fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Restart nginx" } });
      fireEvent.click(screen.getByText("Discard"));
    } else {
      await clickOutside();
    }

    const abandoned = events.filter(({ event }) => event === "desktop_runbook_action_draft_abandoned");
    expect(abandoned).toHaveLength(1);
    expect(abandoned[0]?.properties).toEqual({
      runbook_id: "runbook-1",
      runbook_action_count: 2,
      runbook_has_description: false,
      runbook_idle_timeout_minutes: undefined,
      runbook_action_id: expect.any(String),
      runbook_action_type: "shell",
      runbook_action_method: undefined,
      runbook_action_provider: undefined,
      runbook_action_source_connected: undefined,
      runbook_action_parameter_count: 0,
      runbook_action_has_log_filter: false,
    });
  });

  it("keeps an edited saved step open on a click away, and discards only on request", async () => {
    render(<Harness />);
    fireEvent.click(screen.getByText("Open saved"));
    fireEvent.change(screen.getByLabelText("Title"), {
      target: { value: "Check disks" },
    });
    await clickOutside();
    expect(screen.getByTestId("state").textContent).toContain("open: one");
    fireEvent.click(screen.getByText("Discard"));
    expect(screen.getByTestId("state").textContent).toBe(
      "1 steps, open: none, dirty: false, nudge: 0",
    );
  });

  it("does not open a new step over one with unsaved edits", () => {
    render(<Harness />);
    fireEvent.click(screen.getByText("Open saved"));
    fireEvent.change(screen.getByLabelText("Title"), {
      target: { value: "Check disks" },
    });
    fireEvent.click(screen.getByText("Add"));
    expect(screen.getByTestId("state").textContent).toBe(
      "1 steps, open: one, dirty: true, nudge: 1",
    );
  });

  it("brings a typed new step back when the runbook is opened again", async () => {
    const first = render(<Harness />);
    fireEvent.click(screen.getByText("Add"));
    fireEvent.change(screen.getByLabelText("Title"), {
      target: { value: "Restart nginx" },
    });
    first.unmount();
    render(<Harness />);
    expect(screen.getByTestId("state").textContent).toBe(
      "2 steps, open: one, dirty: true, nudge: 0",
    );
    expect((screen.getByLabelText("Title") as HTMLInputElement).value).toBe(
      "Restart nginx",
    );
    fireEvent.click(screen.getByText("Discard"));
    expect(screen.getByTestId("state").textContent).toBe(
      "1 steps, open: none, dirty: false, nudge: 0",
    );
  });

  it("emits abandonment analytics when a restored new step is discarded", () => {
    const action: RunbookActionRecord = { id: "restored-new", type: "shell", title: "Restored step", command: "df -h" };
    writeStoredStepDraft("runbook-1", { action, baseline: JSON.stringify(action), isNew: true, index: 1 });
    const events: Array<{ event: string; properties?: JsonInputObject }> = [];
    render(<Harness onAnalytics={(event, properties) => { events.push({ event, properties }); }} />);

    fireEvent.click(screen.getByText("Discard"));

    const abandoned = events.filter(({ event }) => event === "desktop_runbook_action_draft_abandoned");
    expect(abandoned).toHaveLength(1);
    expect(abandoned[0]?.properties).toEqual(expect.objectContaining({
      runbook_id: "runbook-1",
      runbook_action_count: 2,
      runbook_action_id: "restored-new",
      runbook_action_type: "shell",
    }));
  });

  it("says why a step cannot be saved yet", () => {
    expect(saveBlockedReasonKey({ title: "  " }, false)).toBe("runbooks.runbook.saveNeedsTitle");
    expect(saveBlockedReasonKey({ title: "Check disk" }, false)).toBe("runbooks.runbook.saveNeedsFixes");
    expect(saveBlockedReasonKey({ title: "" }, true)).toBeNull();
  });

  it("nudges an edited step when the Navbar is clicked", () => {
    render(<Harness />);
    fireEvent.click(screen.getByText("Open saved"));
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Check disks" } });

    fireEvent.mouseDown(screen.getByTestId("navbar-outside"));

    expect(screen.getByTestId("state").textContent).toContain("nudge: 1");
  });

  it("closes an untouched new step when a portal is clicked", () => {
    render(<Harness />);
    fireEvent.click(screen.getByText("Add"));

    fireEvent.mouseDown(screen.getByTestId("portal-outside"));

    expect(screen.getByTestId("state").textContent).toBe("1 steps, open: none, dirty: false, nudge: 0");
  });
});
