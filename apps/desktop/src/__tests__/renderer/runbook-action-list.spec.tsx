// @vitest-environment jsdom

import React, { useState } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import {
  RunbookActionList,
  type SortableItemComponent,
  type SortableItemProps,
} from "@bitsentry-ce/components/desktop/runbook/RunbookActionList";
import { RunbookEditorView } from "@bitsentry-ce/components/desktop/runbook/RunbookEditorView";
import { TooltipProvider } from "@bitsentry-ce/components/ui/tooltip";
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

function actionOrder() {
  const list = document.querySelector<HTMLElement>(
    '[data-tour="runbooks-actions-list"]',
  );
  if (list === null) {
    throw new Error("Runbook action list was not rendered");
  }

  return Array.from(
    list.querySelectorAll<HTMLElement>("[data-runbook-action-id]"),
  ).map((node) => node.dataset.runbookActionId);
}

function connectorCountFor(actionId: string) {
  const action = document.querySelector<HTMLElement>(`[data-runbook-action-id="${actionId}"]`);
  return Array.from(action?.children ?? []).filter(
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
  const [DragProvider] = useState<React.ComponentProps<typeof RunbookEditorView>["DragDropProvider"]>(() => function TestDragProvider({ children, onDragEnd }: Parameters<React.ComponentProps<typeof RunbookEditorView>["DragDropProvider"]>[0]) {
    const finish = (canceled: boolean) => {
      moveActionAfter(registry, "a", "c");
      onDragEnd({ canceled, operation: { source: canceled ? null : { initialIndex: 0, index: 2 } } });
    };
    return <>
      <button type="button" onClick={() => { finish(true); }}>Revalidate drag</button>
      <button type="button" onClick={() => { finish(false); }}>Commit drag</button>
      {children}
    </>;
  });

  return <TooltipProvider><RunbookEditorView
    runbook={currentRunbook}
    unresolvedGlobalKeys={[]}
    idleTimeoutPresets={[]}
    onTitleChange={() => undefined}
    onTitleBlur={() => undefined}
    onDescriptionChange={() => undefined}
    onDescriptionBlur={() => undefined}
    onIdleTimeoutChange={() => undefined}
    onExportRunbooks={() => undefined}
    onOpenResults={() => undefined}
    onRun={() => undefined}
    onDelete={() => undefined}
    onCreateRunbook={() => undefined}
    DragDropProvider={DragProvider}
    SortableItem={makeSortableItem(registry)}
    expandedId={flow.expandedId}
    actionOrderRevision={flow.dragRevision}
    expandedCardRef={flow.expandedCardRef}
    modelDropdownOpen={flow.modelDropdownOpen}
    modelDropdownRef={flow.modelDropdownRef}
    onMouseDownCapture={flow.handleEditorMouseDownCapture}
    onModelDropdownOpenChange={flow.setModelDropdownOpen}
    errorSourceOptions={[]}
    errorSourceLabelsById={{}}
    errorSourcesLoading={false}
    errorSourceCount={0}
    validErrorSourceIds={new Set()}
    pluginDescriptors={[]}
    pluginOptions={[]}
    pluginsLoading={false}
    validPluginActionIdsByPluginId={new Map()}
    llmProviderLabelsByKey={{}}
    llmModelOptions={[]}
    selectableLlmProviderCount={0}
    globalVariables={[]}
    logFilterSamples={flow.logFilterSamples}
    onActionDragStart={flow.handleActionDragStart}
    onActionDragEnd={(event) => {
      flow.handleActionDragEnd(event, (value): value is { initialIndex: number; index: number } =>
        typeof value === "object" && value !== null && "initialIndex" in value && typeof value.initialIndex === "number" && "index" in value && typeof value.index === "number");
    }}
    onActionCardClick={flow.handleActionCardClick}
    onAddActionAt={flow.handleAddActionAt}
    onDeleteAction={() => undefined}
    onLogFilterSampleChange={flow.handleLogFilterSampleChange}
    onSaveAction={() => undefined}
    onUpdateActionDraft={flow.handleUpdateActionDraft}
    onCollapse={flow.requestCollapse}
    draftDirty={flow.expandedDraftDirty}
    unsavedNudge={flow.unsavedNudge}
    savingStep={flow.savingStep}
    onDiscardDraft={flow.collapse}
    runDialogOpen={false}
    runtimeParameters={[]}
    runtimeParameterValues={{}}
    visibleSecureParameters={new Set()}
    missingRuntimeRequiredParameterCount={0}
    onRuntimeParameterValueChange={() => undefined}
    onToggleSecureParameterVisibility={() => undefined}
    onCancelRunDialog={() => undefined}
    onSubmitRunDialog={() => undefined}
    t={(key) => key}
  /></TooltipProvider>;
}

afterEach(() => {
  cleanup();
});

describe("RunbookActionList render outcomes", () => {
  it("restores logical order on a plain rerender after a sortable root moves", () => {
    const registry = new Map<string, HTMLElement>();
    const actions = [makeAction("a"), makeAction("b"), makeAction("c")];
    const view = () => <RunbookActionList
      actions={[...actions]}
      SortableItem={makeSortableItem(registry)}
      isExpanded={() => false}
      renderExpandedCard={() => null}
      renderCollapsedCard={(action) => <div data-action-id={action.id} data-testid={`action-${action.id}`}>{action.title}</div>}
      onAddActionAt={() => undefined}
      t={(key) => Object.entries(translations).find(([name]) => name === key)?.[1] ?? key}
    />;
    const { rerender } = render(view());
    moveActionAfter(registry, "a", "c");

    rerender(view());

    expect(actionOrder()).toEqual(["a", "b", "c"]);
    expect(connectorCountFor("a")).toBe(1);
    expect(connectorCountFor("b")).toBe(1);
    expect(connectorCountFor("c")).toBe(0);
  });

  it("restores logical order after a sortable root is moved without an action reorder", async () => {
    render(<DesktopDragRevalidationHarness />);

    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Revalidate drag" })); });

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
        t={(key) => Object.entries(translations).find(([name]) => name === key)?.[1] ?? key}
      />,
    );

    const addActionButton = screen.getByRole("button", { name: "Add action here" });
    expect(addActionButton.parentElement?.parentElement).toBe(registry.get("a"));
  });

  it("keeps card instances when a drag commits a new order", async () => {
    render(<DesktopDragRevalidationHarness />);
    const first = document.querySelector('[data-runbook-action-id="a"]');

    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Commit drag" })); });

    expect(actionOrder()).toEqual(["b", "c", "a"]);
    expect(document.querySelector('[data-runbook-action-id="a"]')).toBe(first);
  });
});
