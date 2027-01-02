// @vitest-environment jsdom

import { useState } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SortableItemProps } from "@bitsentry-ce/components/desktop/runbook/RunbookActionList";
import type { LlmModelOption } from "@bitsentry-ce/components/desktop/runbook/RunbookActionFieldShared";
import { RunbookEditorView } from "@bitsentry-ce/components/desktop/runbook/RunbookEditorView";
import { useRunbookActionEditorFlow } from "@bitsentry-ce/components/desktop/runbook/useRunbookActionEditorFlow";
import { TooltipProvider } from "@bitsentry-ce/components/ui/tooltip";
import type { RunbookRecord } from "@bitsentry-ce/components/services";

const savedRunbook: RunbookRecord = {
  id: "runbook-1",
  title: "Test runbook",
  description: "",
  revisionNumber: 1,
  actions: [
    { id: "step-1", type: "llm", title: "Summarize", prompt: "Summarize.", llmProviderKey: "openai", llmModel: "gpt-5.6-terra" },
  ],
  createdAt: "2026-12-23T00:00:00.000Z",
  updatedAt: "2026-12-23T00:00:00.000Z",
};

const modelOptions: LlmModelOption[] = [
  { providerKey: "openai", modelId: "gpt-5.6-terra", label: "GPT-5.6 Terra" },
  { providerKey: "openrouter", modelId: "example-lab/listed", label: "example-lab/listed" },
];

function FakeSortableItem({ children }: SortableItemProps) {
  return children({ ref: () => undefined, isDragging: false, isDragSource: false, isDropTarget: false });
}

const savePayloads = vi.fn();

function Editor() {
  const [runbook, setRunbook] = useState<RunbookRecord | null>(savedRunbook);
  const current = runbook ?? savedRunbook;
  const flow = useRunbookActionEditorFlow({
    activeRunbook: savedRunbook,
    activeEditingRunbook: current,
    setEditingRunbook: setRunbook,
    ipcInvoke: async <T,>(_channel: string, payload?: unknown) => {
      savePayloads(payload);
      return current as T;
    },
    captureDesktopAnalyticsEvent: () => undefined,
    replaceRunbook: () => undefined,
    validErrorSourceIds: new Set(),
    validConnectorActionIdsByConnectorId: new Map(),
    llmModelOptions: modelOptions,
  });

  return <TooltipProvider><RunbookEditorView
    runbook={current}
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
    DragDropProvider={({ children }) => <>{children}</>}
    SortableItem={FakeSortableItem}
    expandedId={flow.expandedId}
    actionOrderRevision={flow.dragRevision}
    expandedCardRef={flow.expandedCardRef}
    modelDropdownOpen={flow.modelDropdownOpen}
    modelDropdownRef={flow.modelDropdownRef}
    onModelDropdownOpenChange={flow.setModelDropdownOpen}
    errorSourceOptions={[]}
    errorSourceLabelsById={{}}
    errorSourcesLoading={false}
    errorSourceCount={0}
    validErrorSourceIds={new Set()}
    connectorDescriptors={[]}
    connectorsLoading={false}
    validConnectorActionIdsByConnectorId={new Map()}
    llmProviderLabelsByKey={{}}
    llmModelOptions={modelOptions}
    selectableLlmProviderCount={2}
    globalVariables={[]}
    logFilterSamples={flow.logFilterSamples}
    onActionDragStart={flow.handleActionDragStart}
    onActionDragEnd={() => undefined}
    onActionCardClick={flow.handleActionCardClick}
    onAddActionAt={flow.handleAddActionAt}
    onRequestAddAction={flow.handleRequestAdd}
    onDeleteAction={() => undefined}
    onLogFilterSampleChange={flow.handleLogFilterSampleChange}
    onSaveAction={(actionId) => { void flow.handleSaveAction(actionId); }}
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

function modelField() {
  return screen.queryByPlaceholderText<HTMLInputElement>("runbooks.runbook.leaveBlankToUseThe");
}

function openStepAndTypeModel(model: string) {
  render(<Editor />);
  fireEvent.click(screen.getByText("Summarize"));
  const field = modelField();
  if (field === null) throw new Error("The AI step did not open");
  fireEvent.change(field, { target: { value: model } });
}

async function clickDone() {
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "common.actions.done" })); });
}

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  savePayloads.mockClear();
});

describe("editing the model of a saved AI step", () => {
  it("keeps the step open and says why when the model is unknown", async () => {
    openStepAndTypeModel("not-a-real/model");
    await clickDone();

    expect(modelField()?.value).toBe("not-a-real/model");
    expect(screen.getByText("runbooks.runbook.unknownModel")).toBeTruthy();
    expect(screen.getByText("runbooks.runbook.saveNeedsFixes")).toBeTruthy();
    expect(savePayloads).not.toHaveBeenCalled();
  });

  it.each([
    ["a model a provider lists", "example-lab/listed", { llmProviderKey: "openrouter", llmModel: "example-lab/listed" }],
    ["a placeholder", "{{target_model}}", { llmProviderKey: undefined, llmModel: "{{target_model}}" }],
  ])("saves %s", async (_name, typed, expected) => {
    openStepAndTypeModel(typed);
    expect(screen.queryByText("runbooks.runbook.unknownModel")).toBeNull();
    await clickDone();

    expect(savePayloads).toHaveBeenCalledWith(
      expect.objectContaining({ action: expect.objectContaining(expected) }),
    );
    expect(modelField()).toBeNull();
  });
});
