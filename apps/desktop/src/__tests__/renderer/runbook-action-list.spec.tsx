// @vitest-environment jsdom

import React, { useState } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import {
  RunbookActionList,
  type SortableItemComponent,
  type SortableItemProps,
} from "@bitsentry-ce/components/desktop/runbook/RunbookActionList";
import { useRunbookActionEditorFlow } from "@bitsentry-ce/components/desktop/runbook/useRunbookActionEditorFlow";
import type {
  RunbookActionRecord,
  RunbookRecord,
} from "@bitsentry-ce/components/services";


type SortableNodeRegistry = Map<string, HTMLElement>;

const translations = {
  "runbooks.runbook.addAction": "Add action",
  "runbooks.runbook.addActionHere": "Add action here",
};

function makeAction(id: string): RunbookActionRecord {
  return { id, type: "shell", title: `Action ${id}`, command: "pwd" };
}

function makeRunbook(actions: RunbookActionRecord[]): RunbookRecord {
  return {
    id: "runbook-1",
    title: "Test runbook",
    description: "",
    revisionNumber: 1,
    actions,
    createdAt: "2026-08-13T00:00:00.000Z",
    updatedAt: "2026-08-13T00:00:00.000Z",
  };
}

// One stable component per registry, so a rerender keeps the same element type
// (a new type would remount every card and hide the reorder behaviour).
const sortableItems = new WeakMap<SortableNodeRegistry, SortableItemComponent>();

function makeSortableItem(registry: SortableNodeRegistry): SortableItemComponent {
  const existing = sortableItems.get(registry);
  if (existing !== undefined) {
    return existing;
  }

  function FakeSortableItem({ id, children }: SortableItemProps) {
    return children({
      ref: (node: HTMLElement | null) => {
        if (node === null) {
          registry.delete(id);
        } else {
          registry.set(id, node);
        }
      },
      isDragging: false,
      isDragSource: false,
      isDropTarget: false,
    });
  }

  sortableItems.set(registry, FakeSortableItem);
  return FakeSortableItem;
}

function renderList(
  actions: RunbookActionRecord[],
  registry: SortableNodeRegistry = new Map(),
  revision = 0,
) {
  return render(
    <RunbookActionList
      key={revision}
      actions={actions}
      SortableItem={makeSortableItem(registry)}
      isExpanded={() => false}
      renderExpandedCard={() => null}
      renderCollapsedCard={(action) => (
        <div data-action-id={action.id} data-testid={`action-${action.id}`}>
          {action.title}
        </div>
      )}
      onAddActionAt={() => undefined}
      t={(key) => translations[key as keyof typeof translations] ?? key}
    />,
  );
}

function actionOrder() {
  const list = document.querySelector<HTMLElement>(
    '[data-tour="runbooks-actions-list"]',
  );
  if (list === null) {
    throw new Error("Runbook action list was not rendered");
  }

  return Array.from(
    list.querySelectorAll<HTMLElement>("[data-action-id]"),
  ).map((node) => node.dataset.actionId);
}

function connectorCountFor(actionId: string) {
  const action = screen.getByTestId(`action-${actionId}`);
  return Array.from(action.parentElement?.children ?? []).filter(
    (child) => child.getAttribute("aria-hidden") === "true",
  ).length;
}

function moveActionAfter(
  registry: SortableNodeRegistry,
  sourceId: string,
  targetId: string,
) {
  const source = registry.get(sourceId);
  const target = registry.get(targetId);
  if (source === undefined || target === undefined || target.parentElement === null) {
    throw new Error("Sortable test nodes were not registered");
  }

  target.parentElement.insertBefore(source, target.nextSibling);
}

function DesktopDragRevalidationHarness() {
  const [runbook, setRunbook] = useState<RunbookRecord | null>(() =>
    makeRunbook([makeAction("a"), makeAction("b"), makeAction("c")]),
  );
  const currentRunbook =
    runbook ?? makeRunbook([makeAction("a"), makeAction("b"), makeAction("c")]);
  const [registry] = useState<SortableNodeRegistry>(() => new Map());
  const [dragRevision, setDragRevision] = useState(0);
  const flow = useRunbookActionEditorFlow({
    activeRunbook: currentRunbook,
    activeEditingRunbook: currentRunbook,
    setEditingRunbook: setRunbook,
    ipcInvoke: async <T,>() => currentRunbook as T,
    captureDesktopAnalyticsEvent: () => undefined,
    summarizeRunbookForTelemetry: () => ({}),
    summarizeRunbookActionForTelemetry: () => ({}),
    replaceRunbook: () => undefined,
    validErrorSourceIds: new Set(),
    validPluginActionIdsByPluginId: new Map(),
  });

  return (
    <>
      <button
        type="button"
        onClick={() => {
          moveActionAfter(registry, "a", "c");
          flow.handleActionDragEnd(
            { canceled: true, operation: { source: null } },
            (value): value is { initialIndex: number; index: number } =>
              typeof value === "object" && value !== null,
          );
          setDragRevision((revision) => revision + 1);
        }}
      >
        Revalidate drag
      </button>
      <RunbookActionList
        key={dragRevision}
        actions={currentRunbook.actions}
        SortableItem={makeSortableItem(registry)}
        isExpanded={() => false}
        renderExpandedCard={() => null}
        renderCollapsedCard={(action) => (
          <div data-action-id={action.id} data-testid={`action-${action.id}`}>
            {action.title}
          </div>
        )}
        onAddActionAt={() => undefined}
        t={(key) => translations[key as keyof typeof translations] ?? key}
      />
    </>
  );
}

afterEach(() => {
  cleanup();
});

describe("RunbookActionList render outcomes", () => {
  it("restores logical order after a sortable root is moved without an action reorder", async () => {
    const registry = new Map<string, HTMLElement>();
    const actions = [makeAction("a"), makeAction("b"), makeAction("c")];
    const { rerender } = renderList(actions, registry);

    moveActionAfter(registry, "a", "c");
    await act(async () => {
      rerender(
        <RunbookActionList
          key={1}
          actions={[...actions]}
          SortableItem={makeSortableItem(registry)}
          isExpanded={() => false}
          renderExpandedCard={() => null}
          renderCollapsedCard={(action) => (
            <div data-action-id={action.id} data-testid={`action-${action.id}`}>
              {action.title}
            </div>
          )}
          onAddActionAt={() => undefined}
          t={(key) => translations[key as keyof typeof translations] ?? key}
        />,
      );
    });

    expect(actionOrder()).toEqual(["a", "b", "c"]);
    expect(connectorCountFor("a")).toBe(1);
    expect(connectorCountFor("b")).toBe(1);
    expect(connectorCountFor("c")).toBe(0);
  });

  it("keeps the expanded add-action control inside its sortable element", () => {
    const registry = new Map<string, HTMLElement>();

    render(
      <RunbookActionList
        actions={[makeAction("a"), makeAction("b")]}
        SortableItem={makeSortableItem(registry)}
        isExpanded={(action) => action.id === "a"}
        renderExpandedCard={(action) => (
          <div data-testid={`expanded-${action.id}`}>{action.title}</div>
        )}
        renderCollapsedCard={(action) => (
          <div data-action-id={action.id} data-testid={`action-${action.id}`}>
            {action.title}
          </div>
        )}
        onAddActionAt={() => undefined}
        t={(key) => translations[key as keyof typeof translations] ?? key}
      />,
    );

    const addActionButton = screen.getByRole("button", { name: "Add action here" });
    expect(addActionButton.parentElement?.parentElement).toBe(registry.get("a"));
  });

  it("restores committed order after a drag ends without a commit", async () => {
    render(<DesktopDragRevalidationHarness />);

    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Revalidate drag" })); });

    expect(actionOrder()).toEqual(["a", "b", "c"]);
    expect(connectorCountFor("c")).toBe(0);
  });
});
