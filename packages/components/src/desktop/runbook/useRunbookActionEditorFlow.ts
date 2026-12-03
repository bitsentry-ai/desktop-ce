import type { JsonInputObject } from '../../json.types'
import { useActionState, useCallback, useRef, useState, type Dispatch, type SetStateAction } from "react";

import { rollbackRunbookReorder } from "@bitsentry-ce/core";
import {
  canPersistRunbookAction,
  createDraftAction,
  reorderRunbookActions,
} from "./actionHelpers";
import { cloneRunbook } from "./runbookRecordHelpers";
import {
  actionDraftBaseline,
  isActionDraftDirty,
  type ActionDraftBaseline,
} from "./actionDraftGuard";
import {
  applyStoredStepDraft,
  clearStoredStepDraft,
  readStoredStepDraft,
  writeStoredStepDraft,
} from "./stepDraftStore";
import type {
  DesktopRpcChannel,
  RunbookActionRecord,
  RunbookRecord,
} from "../../services";
import type { DraftReconcileMode } from "./useRunbookCatalogFlow";
import type { LlmModelOption } from "./RunbookActionFieldShared";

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

type UseRunbookActionEditorFlowOptions = {
  activeRunbook: RunbookRecord | null;
  activeEditingRunbook: RunbookRecord | null;
  setEditingRunbook: Dispatch<SetStateAction<RunbookRecord | null>>;
  ipcInvoke: DesktopIpcInvoke;
  captureDesktopAnalyticsEvent: CaptureDesktopAnalyticsEvent;
  summarizeRunbookForTelemetry: (runbook: RunbookRecord) => JsonInputObject;
  summarizeRunbookActionForTelemetry: (action: RunbookActionRecord) => JsonInputObject;
  replaceRunbook: (
    updated: RunbookRecord,
    draftMode?: DraftReconcileMode,
  ) => void;
  validErrorSourceIds: Set<string>;
  validPluginActionIdsByPluginId: Map<string, Set<string>>;
  llmModelOptions?: LlmModelOption[];
  /** Tells the user a step did not save; the open step keeps their edits so they can try again. */
  onActionSaveFailed?: (error: unknown) => void;
};

type RestoredActionEditorDraft = {
  runbook: RunbookRecord;
  actionId: string;
  baseline: string;
  isNew: boolean;
};

function readRestoredActionEditorDraft(runbook: RunbookRecord): RestoredActionEditorDraft | null {
  const stored = readStoredStepDraft(runbook.id);
  if (stored === null) return null;
  const restored = applyStoredStepDraft(runbook, stored);
  if (restored === null) {
    clearStoredStepDraft(runbook.id);
    return null;
  }
  return {
    runbook: restored,
    actionId: stored.action.id,
    baseline: stored.baseline,
    isNew: stored.isNew,
  };
}

export function useRunbookActionEditorFlow({
  activeRunbook,
  activeEditingRunbook,
  setEditingRunbook,
  ipcInvoke,
  captureDesktopAnalyticsEvent,
  summarizeRunbookForTelemetry,
  summarizeRunbookActionForTelemetry,
  replaceRunbook,
  validErrorSourceIds,
  validPluginActionIdsByPluginId,
  llmModelOptions = [],
  onActionSaveFailed,
}: UseRunbookActionEditorFlowOptions) {
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [draftBaseline, setDraftBaseline] =
    useState<ActionDraftBaseline | null>(null);
  const [unsavedNudge, setUnsavedNudge] = useState(0);
  const [dragRevision, setDragRevision] = useState(0);
  const [savingActionId, setSavingActionId] = useState<string | null>(null);
  const expandedCardRef = useRef<HTMLDivElement | null>(null);
  const [temporaryIds, setTemporaryIds] = useState<string[]>([]);
  const [modelDropdownOpen, setModelDropdownOpen] = useState(false);
  const modelDropdownRef = useRef<HTMLDivElement>(null);
  const [logFilterSamples, setLogFilterSamples] = useState<
    Record<string, string>
  >({});
  const suppressExpandOnNextClickRef = useRef(false);

  const resetActionEditorState = useCallback(() => {
    setExpandedId(null);
    setDraftBaseline(null);
    setUnsavedNudge(0);
    setTemporaryIds([]);
  }, []);

  const [previousRunbookId, setPreviousRunbookId] = useState(activeRunbook?.id);
  if (previousRunbookId !== activeRunbook?.id) {
    setPreviousRunbookId(activeRunbook?.id);
    setDragRevision(0);
    setTemporaryIds([]);
    setExpandedId(null);
    setDraftBaseline(null);
    setUnsavedNudge(0);
  }
  const [restoredCheckedForId, setRestoredCheckedForId] = useState<string | null>(null);
  if (activeEditingRunbook === null) {
    if (restoredCheckedForId !== null) setRestoredCheckedForId(null);
  } else if (restoredCheckedForId !== activeEditingRunbook.id) {
    setRestoredCheckedForId(activeEditingRunbook.id);
    const restored = readRestoredActionEditorDraft(activeEditingRunbook);
    if (restored !== null) {
      if (restored.isNew) setTemporaryIds((ids) => [...ids, restored.actionId]);
      setEditingRunbook(restored.runbook);
      setDraftBaseline({ id: restored.actionId, snapshot: restored.baseline });
      setUnsavedNudge(0);
      setExpandedId(restored.actionId);
    }
  }

  const [previousExpandedId, setPreviousExpandedId] = useState(expandedId);
  if (previousExpandedId !== expandedId) {
    setPreviousExpandedId(expandedId);
    setModelDropdownOpen(false);
  }

  const collapse = useCallback(() => {
    setUnsavedNudge(0);
    if (activeEditingRunbook !== null) clearStoredStepDraft(activeEditingRunbook.id);
    if (activeEditingRunbook === null || expandedId === null) {
      setExpandedId(null);
      return;
    }

    if (temporaryIds.includes(expandedId)) {
      const abandonedAction = activeEditingRunbook.actions.find(
        (action) => action.id === expandedId,
      );
      setTemporaryIds((ids) => ids.filter((id) => id !== expandedId));
      if (abandonedAction !== undefined) {
        captureDesktopAnalyticsEvent("desktop_runbook_action_draft_abandoned", {
          ...summarizeRunbookForTelemetry(activeEditingRunbook),
          ...summarizeRunbookActionForTelemetry(abandonedAction),
        });
      }
      setEditingRunbook((prev) => {
        if (prev === null) {
          return prev;
        }

        return {
          ...prev,
          actions: prev.actions.filter((action) => action.id !== expandedId),
        };
      });
      setExpandedId(null);
      return;
    }

    if (activeRunbook === null) {
      setExpandedId(null);
      return;
    }

    const persistedAction = activeRunbook.actions.find(
      (action) => action.id === expandedId,
    );
    if (persistedAction !== undefined) {
      setEditingRunbook((prev) => {
        if (prev === null) {
          return prev;
        }

        return {
          ...prev,
          actions: prev.actions.map((action) => {
            if (action.id === expandedId) {
              return { ...persistedAction };
            }

            return action;
          }),
        };
      });
    }

    setExpandedId(null);
  }, [
    activeEditingRunbook,
    activeRunbook,
    captureDesktopAnalyticsEvent,
    expandedId,
    temporaryIds,
    setEditingRunbook,
    summarizeRunbookActionForTelemetry,
    summarizeRunbookForTelemetry,
  ]);

  const expandedEditingAction =
    expandedId === null ? undefined : activeEditingRunbook?.actions.find((action) => action.id === expandedId);
  const expandedSavedAction =
    expandedId === null ? undefined : activeRunbook?.actions.find((action) => action.id === expandedId);
  const expandedDraftDirty = isActionDraftDirty(draftBaseline, expandedEditingAction, expandedSavedAction);

  const nudgeUnsavedDraft = useCallback(() => {
    setUnsavedNudge((count) => count + 1);
    expandedCardRef.current?.scrollIntoView({
      behavior: "smooth",
      block: "nearest",
    });
  }, []);

  /** A click outside the open step, or Escape: closes it, unless that would throw away unsaved edits. */
  const requestCollapse = useCallback(() => {
    if (expandedDraftDirty) {
      nudgeUnsavedDraft();
      return;
    }
    collapse();
  }, [collapse, expandedDraftDirty, nudgeUnsavedDraft]);

  const [, dispatchOutsideMouseDown] = useActionState((_: EventTarget | null, target: EventTarget | null) => {
    if (!(target instanceof Node)) return target;
    if (modelDropdownOpen && modelDropdownRef.current?.contains(target) === false) setModelDropdownOpen(false);
    if (expandedId !== null && expandedCardRef.current?.contains(target) === false) requestCollapse();
    return target;
  }, null);
  const attachExpandedCard = useCallback((element: HTMLDivElement | null) => {
    expandedCardRef.current = element;
    if (element === null) return undefined;
    const onMouseDown = (event: MouseEvent) => { dispatchOutsideMouseDown(event.target); };
    element.ownerDocument.addEventListener("mousedown", onMouseDown);
    return () => { element.ownerDocument.removeEventListener("mousedown", onMouseDown); };
  }, [dispatchOutsideMouseDown]);

  const keepStepDraft = (action: RunbookActionRecord) => {
    if (activeEditingRunbook === null || action.id !== expandedId) return;
    const dirty = isActionDraftDirty(
      draftBaseline,
      action,
      activeRunbook?.actions.find((saved) => saved.id === action.id),
    );
    if (!dirty) {
      clearStoredStepDraft(activeEditingRunbook.id);
      return;
    }
    writeStoredStepDraft(activeEditingRunbook.id, {
      action,
      baseline: draftBaseline?.snapshot ?? JSON.stringify(action),
      isNew: temporaryIds.includes(action.id),
      index: activeEditingRunbook.actions.findIndex((item) => item.id === action.id),
    });
  };

  const handleUpdateActionDraft = (updatedAction: RunbookActionRecord) => {
    keepStepDraft(updatedAction);
    setEditingRunbook((prev) => {
      if (prev === null) {
        return prev;
      }

      return {
        ...prev,
        actions: prev.actions.map((action) => {
          if (action.id === updatedAction.id) {
            return updatedAction;
          }

          return action;
        }),
      };
    });
  };

  const handleAddActionAt = (insertAt: number) => {
    if (activeEditingRunbook === null) {
      return;
    }
    if (expandedDraftDirty) {
      nudgeUnsavedDraft();
      return;
    }

    const newAction = createDraftAction();
    setDraftBaseline(actionDraftBaseline(newAction));
    setUnsavedNudge(0);
    setTemporaryIds((ids) => [...ids, newAction.id]);
    setEditingRunbook((prev) => {
      if (prev === null) {
        return prev;
      }

      return {
        ...prev,
        actions: [
          ...prev.actions.slice(0, insertAt),
          newAction,
          ...prev.actions.slice(insertAt),
        ],
      };
    });
    setExpandedId(newAction.id);
    captureDesktopAnalyticsEvent("desktop_runbook_action_draft_started", {
      ...summarizeRunbookForTelemetry(activeEditingRunbook),
      insert_position: insertAt,
      draft_action_type: newAction.type,
    });
  };

  const handleSaveAction = async (actionId: string) => {
    if (activeEditingRunbook === null || savingActionId !== null) {
      return;
    }

    const action = activeEditingRunbook.actions.find(
      (item) => item.id === actionId,
    );
    if (action === undefined) {
      return;
    }

    if (
      !canPersistRunbookAction(
        action,
        validErrorSourceIds,
        validPluginActionIdsByPluginId,
        llmModelOptions,
      )
    ) {
      return;
    }

    setSavingActionId(actionId);
    try {
      const updated = await ipcInvoke<RunbookRecord>("runbooks:saveAction", {
        runbookId: activeEditingRunbook.id,
        action: {
          ...action,
          sortOrder: activeEditingRunbook.actions.findIndex(
            (item) => item.id === action.id,
          ),
        },
      });
      setTemporaryIds((ids) => ids.filter((id) => id !== actionId));
      clearStoredStepDraft(activeEditingRunbook.id);
      replaceRunbook(updated);
      setExpandedId(null);
      setSavingActionId(null);
      captureDesktopAnalyticsEvent("desktop_runbook_action_saved", {
        ...summarizeRunbookForTelemetry(updated),
        ...summarizeRunbookActionForTelemetry(action),
      });
    } catch (error) {
      setSavingActionId(null);
      console.error("Failed to save runbook action:", error);
      onActionSaveFailed?.(error);
    }
  };

  const handleDeleteAction = async (actionId: string) => {
    if (activeEditingRunbook === null) {
      return;
    }

    const actionToDelete = activeEditingRunbook.actions.find(
      (action) => action.id === actionId,
    );
    const previousRunbook = cloneRunbook(activeRunbook);
    setExpandedId(null);
    setTemporaryIds((ids) => ids.filter((id) => id !== actionId));
    const stored = readStoredStepDraft(activeEditingRunbook.id);
    if (stored?.action.id === actionId) clearStoredStepDraft(activeEditingRunbook.id);

    setEditingRunbook((prev) => {
      if (prev === null) {
        return prev;
      }

      return {
        ...prev,
        actions: prev.actions.filter((action) => action.id !== actionId),
      };
    });

    try {
      const updated = await ipcInvoke<RunbookRecord>("runbooks:deleteAction", {
        runbookId: activeEditingRunbook.id,
        actionId,
      });
      replaceRunbook(updated);
      if (actionToDelete !== undefined) {
        captureDesktopAnalyticsEvent("desktop_runbook_action_deleted", {
          ...summarizeRunbookForTelemetry(updated),
          ...summarizeRunbookActionForTelemetry(actionToDelete),
        });
      }
    } catch (error) {
      console.error("Failed to delete runbook action:", error);
      setEditingRunbook(previousRunbook);
    }
  };

  const handleReorder = async (nextActions: RunbookActionRecord[]) => {
    if (activeEditingRunbook === null) {
      return;
    }

    const previousActionIds = activeEditingRunbook.actions.map(
      (action) => action.id,
    );
    setEditingRunbook((prev) => {
      if (prev === null) {
        return prev;
      }

      return {
        ...prev,
        actions: nextActions,
      };
    });

    try {
      const updated = await ipcInvoke<RunbookRecord>(
        "runbooks:reorderActions",
        {
          runbookId: activeEditingRunbook.id,
          actionIdsInOrder: nextActions.map((action) => action.id),
        },
      );
      // A reorder must not adopt the server's action objects: another card may
      // be expanded with unsaved edits that only exist in the draft.
      replaceRunbook(updated, "preserve-actions");
      captureDesktopAnalyticsEvent("desktop_runbook_actions_reordered", {
        ...summarizeRunbookForTelemetry(updated),
      });
    } catch (error) {
      console.error("Failed to reorder runbook actions:", error);
      setEditingRunbook((prev) =>
        rollbackRunbookReorder(prev, previousActionIds),
      );
    }
  };

  const handleActionDragEnd = (event: DesktopDragEndEvent, isSortable: (value: unknown) => value is SortableSourceLike) => {
    const revalidateActionOrder = () => {
      setDragRevision((revision) => revision + 1);
      setEditingRunbook((prev) => {
        if (prev === null) {
          return prev;
        }

        return { ...prev, actions: [...prev.actions] };
      });
    };

    window.setTimeout(() => {
      suppressExpandOnNextClickRef.current = false;
    }, 0);
    if (event.canceled) {
      revalidateActionOrder();
      return;
    }

    const source = event.operation.source;
    if (source === null || !isSortable(source)) {
      revalidateActionOrder();
      return;
    }

    const { initialIndex, index } = source;
    const actions = activeEditingRunbook?.actions ?? [];
    const next = reorderRunbookActions(actions, initialIndex, index);
    if (next === null) {
      revalidateActionOrder();
      return;
    }

    void handleReorder(next);
  };

  const handleActionDragStart = () => {
    suppressExpandOnNextClickRef.current = true;
  };

  const handleActionCardClick = (actionId: string) => {
    if (suppressExpandOnNextClickRef.current) {
      suppressExpandOnNextClickRef.current = false;
      return;
    }
    if (expandedDraftDirty && actionId !== expandedId) {
      nudgeUnsavedDraft();
      return;
    }

    setDraftBaseline(
      actionDraftBaseline(
        activeEditingRunbook?.actions.find((action) => action.id === actionId),
      ),
    );
    setUnsavedNudge(0);
    setExpandedId(actionId);
  };

  const handleLogFilterSampleChange = (actionId: string, value: string) => {
    setLogFilterSamples((prev) => ({
      ...prev,
      [actionId]: value,
    }));
  };

  return {
    expandedId,
    dragRevision,
    expandedCardRef: attachExpandedCard,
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
    savingStep: savingActionId !== null,
    resetActionEditorState,
    setModelDropdownOpen,
  };
}
