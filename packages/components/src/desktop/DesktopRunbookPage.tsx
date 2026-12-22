import type { JsonInputObject } from '../json.types'
import {
  type ReactNode,
} from "react";
import { useSearchParams } from "react-router-dom";
import { useToast } from "../hooks/use-toast";
import type { SortableItemComponent } from "./runbook/RunbookActionList";
import { RunbookEditorScreen } from "./runbook/RunbookEditorScreen";
import { RunbookLibraryScreen } from "./runbook/RunbookLibraryScreen";
import { useRunbookDeleteFlow } from "./runbook/useRunbookDeleteFlow";
import { useRunbookActionEditorFlow } from "./runbook/useRunbookActionEditorFlow";
import { useRunbookCatalogFlow } from "./runbook/useRunbookCatalogFlow";
import { useRunbookExecutionFlow } from "./runbook/useRunbookExecutionFlow";
import { useRunbookImportFlow } from "./runbook/useRunbookImportFlow";
import { useRunbookMetadataFlow } from "./runbook/useRunbookMetadataFlow";
import { useRunbookNavigation } from "./runbook/useRunbookNavigation";
import { useRunbookPersistenceFlow } from "./runbook/useRunbookPersistenceFlow";
import { useRunbookResourceData } from "./runbook/useRunbookResourceData";
import {
  summarizeRunbookForTelemetry,
} from "./runbook/runbookRecordHelpers";
import type { DesktopRpcChannel } from "@bitsentry-ce/core/features/desktop/desktop-ipc-contract";
import { useGlobalVariables } from "../services/hooks";
import {
  type DesktopBitsentryApi,
  getDesktopApi,
} from "../services/desktop-api";
import { useTranslation } from "@bitsentry-ce/i18n";

type DesktopIpcInvoke = <T>(
  channel: DesktopRpcChannel,
  payload?: unknown,
) => Promise<T>;

type CaptureDesktopAnalyticsEvent = (
  event: string,
  properties?: JsonInputObject,
) => void;

type SortableSourceLike = {
  initialIndex: number;
  index: number;
};

type DesktopDragEndEvent = {
  canceled?: boolean;
  operation: {
    source: unknown;
  };
};

type DesktopDragDropRuntime = {
  DragDropProvider: (props: {
    children: ReactNode;
    onDragStart?: () => void;
    onDragEnd: (event: DesktopDragEndEvent) => void;
  }) => ReactNode;
  isSortable: (value: unknown) => value is SortableSourceLike;
  SortableItem: SortableItemComponent;
};

type DesktopRunbookPageProps = {
  ipcInvoke: DesktopIpcInvoke;
  captureDesktopAnalyticsEvent: CaptureDesktopAnalyticsEvent;
  dragDropRuntime: DesktopDragDropRuntime;
};

function requireDesktopApi(): ReturnType<typeof getDesktopApi> & {
  llm: NonNullable<DesktopBitsentryApi["llm"]>;
  dialog: NonNullable<DesktopBitsentryApi["dialog"]>;
} {
  const desktopApi = getDesktopApi();
  if (desktopApi?.llm === undefined || desktopApi.dialog === undefined) {
    throw new Error("Desktop API bridge unavailable");
  }

  return desktopApi as DesktopBitsentryApi & {
    llm: NonNullable<DesktopBitsentryApi["llm"]>;
    dialog: NonNullable<DesktopBitsentryApi["dialog"]>;
  };
}

export default function DesktopRunbookPage({
  ipcInvoke,
  captureDesktopAnalyticsEvent,
  dragDropRuntime,
}: DesktopRunbookPageProps) {
  const { DragDropProvider, isSortable } = dragDropRuntime;
  const { t } = useTranslation();
  const [searchParams] = useSearchParams();
  const activeId = searchParams.get("id");
  const { toast } = useToast();
  const { data: globalVariables } = useGlobalVariables();
  const {
    openResult,
    openRunbook,
    openRunbookResults,
    openRunbooks,
  } = useRunbookNavigation();

  const {
    resourcesFailed,
    retryResources,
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
  } = useRunbookResourceData({
    ipcInvoke,
  });

  const {
    activeEditingRunbook,
    activeRunbook,
    handleDeleteSuccess,
    handleNew,
    loading,
    loadError,
    retryLoad,
    refreshRunbooks,
    replaceRunbook,
    runbooks,
    setEditingRunbook,
  } = useRunbookCatalogFlow({
    activeId,
    ipcInvoke,
    captureDesktopAnalyticsEvent,
    summarizeRunbookForTelemetry,
    navigateToRunbook: openRunbook,
    navigateToRunbooks: openRunbooks,
  });

  const {
    editingRunbook: actionEditingRunbook,
    expandedId,
    dragRevision,
    expandedCardRef,
    actionEditorRootRef,
    prepareActionEditor,
    modelDropdownOpen,
    modelDropdownRef,
    logFilterSamples,
    handleActionDragEnd,
    handleActionDragStart,
    handleActionCardClick,
    handleAddActionAt,
    handleDeleteAction,
    handleLogFilterSampleChange,
    handleSaveAction,
    handleUpdateActionDraft,
    collapse,
    requestCollapse,
    expandedDraftDirty,
    unsavedNudge,
    savingStep,
    setModelDropdownOpen,
  } = useRunbookActionEditorFlow({
    activeRunbook,
    activeEditingRunbook,
    setEditingRunbook,
    ipcInvoke,
    captureDesktopAnalyticsEvent,
    replaceRunbook,
    validErrorSourceIds,
    validPluginActionIdsByPluginId,
    llmModelOptions,
    onActionSaveFailed: (error) => {
      toast({
        title: t("runbooks.runbook.saveStepFailed"),
        description: error instanceof Error ? error.message : undefined,
        variant: "destructive",
      });
    },
    onActionDeleteFailed: (error) => {
      toast({
        title: t("runbooks.runbook.deleteStepFailed"),
        description: error instanceof Error ? error.message : undefined,
        variant: "destructive",
      });
    },
  });

  const {
    importDialogOpen,
    importArtifact,
    importConflictPolicy,
    importPreviewSummary,
    importResultSummary,
    importPreviewLoading,
    importSubmitting,
    importErrorMessage,
    includeGlobalsOnImport,
    setImportConflictPolicy,
    setIncludeGlobalsOnImport,
    handleCloseImportDialog,
    handleOpenImportDialog,
    handleConfirmImport,
  } = useRunbookImportFlow({
    ipcInvoke,
    refreshRunbooks,
    captureDesktopAnalyticsEvent,
    t,
    toast,
  });

  const {
    runDialogOpen,
    runtimeParameters,
    runtimeParameterValues,
    visibleSecureParameters,
    missingRuntimeRequiredParameters,
    handleRun,
    handleSubmitRun,
    handleRuntimeParameterValueChange,
    handleToggleSecureParameterVisibility,
    handleCancelRunDialog,
  } = useRunbookExecutionFlow({
    editingRunbook: actionEditingRunbook,
    ipcInvoke,
    captureDesktopAnalyticsEvent,
    summarizeRunbookForTelemetry,
    navigateToResult: openResult,
    t,
  });

  const {
    deleteDialogOpen,
    deleteConfirmText,
    isDeletingRunbook,
    setDeleteConfirmText,
    handleOpenDeleteDialog,
    handleConfirmDeleteRunbook,
    handleDeleteDialogCancel,
    handleDeleteDialogOpenChange,
  } = useRunbookDeleteFlow({
    activeEditingRunbook: actionEditingRunbook,
    runbooks,
    ipcInvoke,
    captureDesktopAnalyticsEvent,
    summarizeRunbookForTelemetry,
    onDeleteSuccess: handleDeleteSuccess,
  });
  const {
    commitMeta,
    handleExportRunbooks,
    handleIdleTimeoutChange,
  } = useRunbookPersistenceFlow({
    activeRunbook,
    editingRunbook: actionEditingRunbook,
    runbooks,
    setEditingRunbook,
    replaceRunbook,
    ipcInvoke,
    showSaveDialog: (options) => requireDesktopApi().dialog.showSaveDialog(options),
    t,
    toast,
  });
  const {
    handleDescriptionBlur,
    handleDescriptionChange,
    handleTitleBlur,
    handleTitleChange,
    unresolvedGlobalKeys,
  } = useRunbookMetadataFlow({
    activeEditingRunbook: actionEditingRunbook,
    globalVariables,
    setEditingRunbook,
    commitMeta,
  });

  if (actionEditingRunbook === null) {
    return (
      <RunbookLibraryScreen
        libraryProps={{
          loading,
          loadError,
          onRetryLoad() {
            void retryLoad();
          },
          runbooks,
          onOpenImportDialog() {
            void handleOpenImportDialog();
          },
          onCreateRunbook() {
            void handleNew();
          },
          onOpenRunbook: openRunbook,
          onExportRunbooks(runbookId) {
            void handleExportRunbooks(runbookId);
          },
          onOpenRunbookResults: openRunbookResults,
          t,
        }}
        importDialogProps={{
          open: importDialogOpen,
          artifact: importArtifact,
          conflictPolicy: importConflictPolicy,
          includeGlobals: includeGlobalsOnImport,
          previewSummary: importPreviewSummary,
          resultSummary: importResultSummary,
          previewLoading: importPreviewLoading,
          importLoading: importSubmitting,
          errorMessage: importErrorMessage,
          onConflictPolicyChange: setImportConflictPolicy,
          onIncludeGlobalsChange: setIncludeGlobalsOnImport,
          onImport() {
            void handleConfirmImport();
          },
          onClose: handleCloseImportDialog,
        }}
      />
    );
  }

  return (
    <RunbookEditorScreen
      loading={loading}
      loadingLabel={t("runbooks.runbook.loadingRunbooks_2")}
      editorProps={{
        runbook: actionEditingRunbook,
        unresolvedGlobalKeys,
        resourcesFailed,
        onRetryResources: retryResources,
        idleTimeoutPresets: [15, 30, 60, 0].map((value) => ({
          value,
          label: value === 0 ? t("runbooks.runbook.noTimeout") : t("runbooks.runbooks.idleTimeoutMinutesShort", { count: value }),
        })),
        onTitleChange: handleTitleChange,
        onTitleBlur: handleTitleBlur,
        onDescriptionChange: handleDescriptionChange,
        onDescriptionBlur: handleDescriptionBlur,
        onIdleTimeoutChange: handleIdleTimeoutChange,
        onExportRunbooks(runbookId) {
          void handleExportRunbooks(runbookId);
        },
        onOpenResults: openRunbookResults,
        onRun: handleRun,
        onDelete: handleOpenDeleteDialog,
        onCreateRunbook() {
          void handleNew();
        },
        DragDropProvider,
        SortableItem: dragDropRuntime.SortableItem,
        expandedId,
        actionOrderRevision: dragRevision,
        expandedCardRef,
        actionEditorRootRef,
        onActionEditorMouseDown: prepareActionEditor,
        modelDropdownOpen,
        modelDropdownRef,
        onModelDropdownOpenChange: setModelDropdownOpen,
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
        globalVariables: globalVariables ?? [],
        logFilterSamples,
        onActionDragStart: handleActionDragStart,
        onActionDragEnd(event) {
          handleActionDragEnd(event, isSortable);
        },
        onActionCardClick: handleActionCardClick,
        onAddActionAt: handleAddActionAt,
        onDeleteAction(actionId) {
          void handleDeleteAction(actionId);
        },
        onLogFilterSampleChange: handleLogFilterSampleChange,
        onSaveAction(actionId) {
          void handleSaveAction(actionId);
        },
        onUpdateActionDraft: handleUpdateActionDraft,
        onCollapse: requestCollapse,
        draftDirty: expandedDraftDirty,
        unsavedNudge,
        savingStep,
        onDiscardDraft: collapse,
        runDialogOpen,
        runtimeParameters,
        runtimeParameterValues,
        visibleSecureParameters,
        missingRuntimeRequiredParameterCount:
          missingRuntimeRequiredParameters.length,
        onRuntimeParameterValueChange: handleRuntimeParameterValueChange,
        onToggleSecureParameterVisibility:
          handleToggleSecureParameterVisibility,
        onCancelRunDialog: handleCancelRunDialog,
        onSubmitRunDialog: handleSubmitRun,
        t,
      }}
      deleteDialogProps={{
        open: deleteDialogOpen,
        runbookTitle: actionEditingRunbook.title,
        confirmText: deleteConfirmText,
        isDeleting: isDeletingRunbook,
        onConfirmTextChange: setDeleteConfirmText,
        onCancel: handleDeleteDialogCancel,
        onConfirm() {
          void handleConfirmDeleteRunbook();
        },
        onOpenChange: handleDeleteDialogOpenChange,
        t,
      }}
    />
  );
}
