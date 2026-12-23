import type { ReactNode, Ref } from "react";

import { BookOpen, Plus } from "../../icons";
import { Button } from "../../ui/button";
import type {
  GlobalVariable,
  PluginDescriptor,
  RunbookActionRecord,
  RunbookActionType,
  RunbookLlmProviderKey,
  RunbookRecord,
} from "../../services";
import {
  actionSummary,
  ACTION_META,
  ACTION_TYPES,
  getActionMeta,
  getRunbookActionRenderState,
  getRunbookCollapsedActionTitle,
  TypeBadge,
} from "./actionHelpers";
import {
  getRunbookMetadataIssues,
  resolvedIdleTimeoutMinutes,
} from "./editorStateHelpers";
import type { LlmModelOption } from "./RunbookActionFieldShared";
import { RunbookActionList, type SortableItemComponent } from "./RunbookActionList";
import { RunbookCollapsedActionCard } from "./RunbookCollapsedActionCard";
import { RunbookEditorHeader } from "./RunbookEditorHeader";
import { RunbookEmptyState } from "./RunbookEmptyState";
import { RunbookExpandedActionCard } from "./RunbookExpandedActionCard";
import { RunbookRunDialog } from "./RunbookRunDialog";
import type { IdleTimeoutPreset, RuntimeParameterDefinition, TranslationFn } from "./types";

type DesktopDragEndEvent = {
  canceled?: boolean;
  operation: {
    source: unknown;
  };
};

// Module scope so every collapsed card gets the same function on every render.
function renderActionTypeBadge(type: RunbookActionType) {
  return <TypeBadge type={type} />;
}

type DragDropProviderComponent = (props: {
  children: ReactNode;
  onDragStart?: () => void;
  onDragEnd: (event: DesktopDragEndEvent) => void;
}) => ReactNode;

type RunbookEditorViewProps = {
  runbook: RunbookRecord;
  unresolvedGlobalKeys: string[];
  resourcesFailed?: boolean;
  onRetryResources?: () => void;
  idleTimeoutPresets: readonly IdleTimeoutPreset[];
  onTitleChange: (value: string) => void;
  onTitleBlur: () => void;
  onDescriptionChange: (value: string) => void;
  onDescriptionBlur: () => void;
  onIdleTimeoutChange: (value: number) => void;
  onExportRunbooks: (runbookId: string) => void;
  onOpenResults: (runbookId: string) => void;
  onRun: () => void;
  onDelete: () => void;
  onCreateRunbook: () => void;
  DragDropProvider: DragDropProviderComponent;
  SortableItem: SortableItemComponent;
  expandedId: string | null;
  actionOrderRevision: number;
  expandedCardRef: Ref<HTMLDivElement>;
  actionEditorRootRef?: Ref<HTMLDivElement>;
  onActionEditorMouseDown?: () => void;
  modelDropdownOpen: boolean;
  modelDropdownRef: Ref<HTMLDivElement>;
  onModelDropdownOpenChange: (open: boolean) => void;
  errorSourceOptions: Array<{ id: string; label: string }>;
  errorSourceLabelsById: Record<string, string>;
  errorSourcesLoading: boolean;
  errorSourceCount: number;
  validErrorSourceIds: Set<string>;
  pluginDescriptors: PluginDescriptor[];
  pluginOptions: Array<{ id: string; label: string }>;
  pluginsLoading: boolean;
  validPluginActionIdsByPluginId: Map<string, Set<string>>;
  llmProviderLabelsByKey: Partial<Record<RunbookLlmProviderKey, string>>;
  llmModelOptions: LlmModelOption[];
  selectableLlmProviderCount: number;
  globalVariables: GlobalVariable[];
  logFilterSamples: Record<string, string>;
  onActionDragStart: () => void;
  onActionDragEnd: (event: DesktopDragEndEvent) => void;
  onActionCardClick: (actionId: string) => void;
  onAddActionAt: (index: number) => void;
  onDeleteAction: (actionId: string) => void;
  onLogFilterSampleChange: (actionId: string, value: string) => void;
  onSaveAction: (actionId: string) => void;
  onUpdateActionDraft: (action: RunbookActionRecord) => void;
  onCollapse: () => void;
  draftDirty?: boolean;
  unsavedNudge?: number;
  savingStep?: boolean;
  onDiscardDraft?: () => void;
  runDialogOpen: boolean;
  runtimeParameters: RuntimeParameterDefinition[];
  runtimeParameterValues: Record<string, string>;
  visibleSecureParameters: Set<string>;
  missingRuntimeRequiredParameterCount: number;
  onRuntimeParameterValueChange: (key: string, value: string) => void;
  onToggleSecureParameterVisibility: (key: string) => void;
  onCancelRunDialog: () => void;
  onSubmitRunDialog: () => void;
  t: TranslationFn;
};

export function RunbookEditorView({
  runbook,
  unresolvedGlobalKeys,
  resourcesFailed,
  onRetryResources,
  idleTimeoutPresets,
  onTitleChange,
  onTitleBlur,
  onDescriptionChange,
  onDescriptionBlur,
  onIdleTimeoutChange,
  onExportRunbooks,
  onOpenResults,
  onRun,
  onDelete,
  onCreateRunbook,
  DragDropProvider,
  SortableItem,
  expandedId,
  actionOrderRevision,
  expandedCardRef,
  actionEditorRootRef,
  onActionEditorMouseDown,
  modelDropdownOpen,
  modelDropdownRef,
  onModelDropdownOpenChange,
  errorSourceOptions,
  errorSourceLabelsById,
  errorSourcesLoading,
  errorSourceCount,
  validErrorSourceIds,
  pluginDescriptors,
  pluginOptions,
  pluginsLoading,
  validPluginActionIdsByPluginId,
  llmProviderLabelsByKey,
  llmModelOptions,
  selectableLlmProviderCount,
  globalVariables,
  logFilterSamples,
  onActionDragStart,
  onActionDragEnd,
  onActionCardClick,
  onAddActionAt,
  onDeleteAction,
  onLogFilterSampleChange,
  onSaveAction,
  onUpdateActionDraft,
  onCollapse,
  draftDirty,
  unsavedNudge,
  savingStep,
  onDiscardDraft,
  runDialogOpen,
  runtimeParameters,
  runtimeParameterValues,
  visibleSecureParameters,
  missingRuntimeRequiredParameterCount,
  onRuntimeParameterValueChange,
  onToggleSecureParameterVisibility,
  onCancelRunDialog,
  onSubmitRunDialog,
  t,
}: RunbookEditorViewProps) {
  const currentTimeoutMinutes = resolvedIdleTimeoutMinutes(runbook);
  const currentTimeoutLabel =
    idleTimeoutPresets.find((preset) => preset.value === currentTimeoutMinutes)
      ?.label ?? t("runbooks.runbooks.idleTimeoutMinutesShort", { count: currentTimeoutMinutes });

  return (
    <div ref={actionEditorRootRef} onMouseDownCapture={onActionEditorMouseDown} className="flex flex-1 flex-col overflow-hidden">
      <RunbookEditorHeader
        runbook={runbook}
        metaIssues={getRunbookMetadataIssues(runbook, t)}
        currentTimeoutMinutes={currentTimeoutMinutes}
        currentTimeoutLabel={currentTimeoutLabel}
        idleTimeoutPresets={idleTimeoutPresets}
        onTitleChange={onTitleChange}
        onTitleBlur={onTitleBlur}
        onDescriptionChange={onDescriptionChange}
        onDescriptionBlur={onDescriptionBlur}
        onIdleTimeoutChange={onIdleTimeoutChange}
        onExport={() => {
          onExportRunbooks(runbook.id);
        }}
        onOpenResults={() => {
          onOpenResults(runbook.id);
        }}
        onRun={onRun}
        onDelete={onDelete}
        onCreateRunbook={onCreateRunbook}
        t={t}
      />
      {unresolvedGlobalKeys.length > 0 && (
        <div className="border-b border-border bg-muted/40 px-4 py-3 text-xs text-foreground">
          {t("runbooks.runbook.thisRunbookReferencesMissingGlobals")}{" "}
          {unresolvedGlobalKeys.join(", ")}
          {t("runbooks.runbook.addThemInAppSettings")}
        </div>
      )}
      {resourcesFailed === true && (
        <div role="alert" className="flex items-center justify-between gap-3 border-b border-border bg-muted/40 px-4 py-3 text-xs text-foreground">
          {t("runbooks.runbook.failedToLoadPluginsAndSources")}
          <Button type="button" size="sm" variant="outline" onClick={onRetryResources}>
            {t("common.actions.tryAgain")}
          </Button>
        </div>
      )}
      <div className="flex-1 overflow-y-auto px-4 py-4 sm:px-6 sm:py-6">
        {runbook.actions.length === 0 && (
          <RunbookEmptyState
            icon={<BookOpen />}
            title={t("runbooks.runbook.noActionsYetTitle")}
            description={t("runbooks.runbook.noActionsYetDescription")}
            actions={
              <Button
                type="button"
                onClick={() => {
                  onAddActionAt(0);
                }}
                className="max-sm:h-11"
              >
                <Plus aria-hidden="true" />
                {t("runbooks.runbook.addFirstAction")}
              </Button>
            }
          />
        )}
        {runbook.actions.length > 0 && (
          <DragDropProvider
            onDragStart={onActionDragStart}
            onDragEnd={onActionDragEnd}
          >
            <RunbookActionList
              key={actionOrderRevision}
              className="max-w-[960px]"
              actions={runbook.actions}
              SortableItem={SortableItem}
              isExpanded={(action) => expandedId === action.id}
              renderExpandedCard={(action) => {
                const {
                  canSaveAction,
                  headers,
                  httpBodyPlaceholder,
                  httpBodyValue,
                  isGetHttpMethod,
                  isMissingErrorSource,
                  llmProviderHint,
                  logFilterErrors,
                  logFilterPreview,
                  logFilterSample,
                  logFilterToggleText,
                  modelBorderClass,
                  parameterErrors,
                  parameters,
                  sourceHelpClass,
                  sourceHelpText,
                  sourcePlaceholderText,
                  sourceSelectClass,
                  sourceSelectValue,
                } = getRunbookActionRenderState({
                  action,
                  modelDropdownOpen,
                  validErrorSourceIds,
                  validPluginActionIdsByPluginId,
                  llmModelOptions,
                  selectableLlmProviderCount,
                  llmProviderLabelsByKey,
                  errorSourcesLoading,
                  errorSourceCount,
                  logFilterSamples,
                  t,
                });

                return (
                  <RunbookExpandedActionCard
                    action={action}
                    expandedCardRef={expandedCardRef}
                    actionTypes={ACTION_TYPES}
                    actionMeta={ACTION_META}
                    titlePlaceholder={getActionMeta(action.type).placeholderKey}
                    canSaveAction={canSaveAction}
                    headers={headers}
                    httpMethods={["GET", "POST", "PUT", "PATCH", "DELETE"]}
                    httpBodyPlaceholder={httpBodyPlaceholder}
                    httpBodyValue={httpBodyValue}
                    isGetHttpMethod={isGetHttpMethod}
                    llmModelOptions={llmModelOptions}
                    llmProviderHint={llmProviderHint}
                    llmProviderLabelsByKey={llmProviderLabelsByKey}
                    modelBorderClass={modelBorderClass}
                    modelDropdownOpen={modelDropdownOpen}
                    modelDropdownRef={modelDropdownRef}
                    onModelDropdownOpenChange={onModelDropdownOpenChange}
                    errorSourceOptions={errorSourceOptions}
                    errorSourcesLoading={errorSourcesLoading}
                    pluginDescriptors={pluginDescriptors}
                    pluginOptions={pluginOptions}
                    pluginsLoading={pluginsLoading}
                    isMissingErrorSource={isMissingErrorSource}
                    sourceHelpClass={sourceHelpClass}
                    sourceHelpText={sourceHelpText}
                    sourcePlaceholderText={sourcePlaceholderText}
                    sourceSelectClass={sourceSelectClass}
                    sourceSelectValue={sourceSelectValue}
                    parameters={parameters}
                    parameterErrors={parameterErrors}
                    globalVariables={globalVariables}
                    logFilterErrors={logFilterErrors}
                    logFilterPreview={logFilterPreview}
                    logFilterSample={logFilterSample}
                    logFilterToggleText={logFilterToggleText}
                    onCollapse={onCollapse}
                    draftDirty={draftDirty}
                    unsavedNudge={unsavedNudge}
                    saving={savingStep}
                    onDiscardDraft={onDiscardDraft}
                    onActionChange={onUpdateActionDraft}
                    onLogFilterSampleChange={(value) => {
                      onLogFilterSampleChange(action.id, value);
                    }}
                    onDeleteAction={onDeleteAction}
                    onSaveAction={onSaveAction}
                    t={t}
                  />
                );
              }}
              renderCollapsedCard={(action, index, sortableApi) => {
                const collapsedActionTitle = getRunbookCollapsedActionTitle(
                  action,
                  t,
                );

                return (
                  <RunbookCollapsedActionCard
                    index={index}
                    collapsedActionTitle={collapsedActionTitle}
                    actionType={action.type}
                    summary={actionSummary(
                      action,
                      errorSourceLabelsById,
                      llmProviderLabelsByKey,
                      pluginDescriptors,
                      t,
                    )}
                    isDragging={sortableApi.isDragging}
                    isDragSource={sortableApi.isDragSource}
                    isDropTarget={sortableApi.isDropTarget}
                    onClick={() => {
                      onActionCardClick(action.id);
                    }}
                    onDelete={() => {
                      onDeleteAction(action.id);
                    }}
                    deleteTitle={t("runbooks.runbook.deleteAction_2")}
                    renderTypeBadge={renderActionTypeBadge}
                  />
                );
              }}
              onAddActionAt={onAddActionAt}
              t={t}
            />
          </DragDropProvider>
        )}
      </div>
      <RunbookRunDialog
        open={runDialogOpen}
        runtimeParameters={runtimeParameters}
        runtimeParameterValues={runtimeParameterValues}
        visibleSecureParameters={visibleSecureParameters}
        missingRuntimeRequiredParameterCount={
          missingRuntimeRequiredParameterCount
        }
        onValueChange={onRuntimeParameterValueChange}
        onToggleVisibility={onToggleSecureParameterVisibility}
        onCancel={onCancelRunDialog}
        onSubmit={onSubmitRunDialog}
        t={t}
      />
    </div>
  );
}
