import type { JsonInputObject } from '../../json.types'
import { useCallback, useId, useMemo, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { create } from "zustand";
import { useStore } from "zustand/react";

import { rollbackRunbookReorder } from "@bitsentry-ce/core";
import {
  canPersistRunbookAction,
  createDraftAction,
  reorderRunbookActions,
} from "./actionHelpers";
import { summarizeRunbookActionForTelemetry as summarizeActionTelemetry, summarizeRunbookForTelemetry as summarizeRunbookTelemetry } from "./runbookRecordHelpers";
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
  RunbookActionRecord,
  RunbookActionType,
  RunbookRecord,
} from "../../services/contracts";
import type { DraftReconcileMode } from "./useRunbookCatalogFlow";
import type { LlmModelOption } from "./RunbookActionFieldShared";
import type { DesktopDragEndEvent, DesktopIpcInvoke } from "./types";

type CaptureDesktopAnalyticsEvent = (
  event: string,
  properties?: JsonInputObject,
) => void;

type SortableSourceLike = {
  initialIndex: number;
  index: number;
};

type UseRunbookActionEditorFlowOptions = {
  activeRunbook: RunbookRecord | null;
  activeEditingRunbook: RunbookRecord | null;
  setEditingRunbook: Dispatch<SetStateAction<RunbookRecord | null>>;
  ipcInvoke: DesktopIpcInvoke;
  captureDesktopAnalyticsEvent: CaptureDesktopAnalyticsEvent;
  replaceRunbook: (
    updated: RunbookRecord,
    draftMode?: DraftReconcileMode,
  ) => void;
  validErrorSourceIds: Set<string>;
  validConnectorActionIdsByConnectorId: Map<string, Set<string>>;
  llmModelOptions?: LlmModelOption[];
  /** Tells the user a step did not save; the open step keeps their edits so they can try again. */
  onActionSaveFailed?: (error: unknown) => void;
  onActionDeleteFailed?: (error: unknown) => void;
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
  if (restored === null) return null;
  return {
    runbook: restored,
    actionId: stored.action.id,
    baseline: stored.baseline,
    isNew: stored.isNew,
  };
}

function mergeDraftWithCatalog(catalog: RunbookRecord | null, draft: RunbookRecord | null): RunbookRecord | null {
  if (draft === null) return catalog;
  if (catalog === null || catalog.id !== draft.id) return draft;
  return { ...catalog, actions: draft.actions };
}

function collapseActionInDraft(current: RunbookRecord | null, actionId: string, savedAction: RunbookActionRecord | null, temporary: boolean): RunbookRecord | null {
  if (current === null) return current;
  if (temporary) return { ...current, actions: current.actions.filter((action) => action.id !== actionId) };
  if (savedAction === null) return current;
  return { ...current, actions: current.actions.map((action) => action.id === actionId ? { ...savedAction } : action) };
}

interface OpenStepEditorState {
  runbookId: string | null;
  expandedId: string | null;
  draftBaseline: ActionDraftBaseline | null;
  unsavedNudge: number;
  modelDropdownOpen: boolean;
  dirty: boolean;
  temporaryIds: string[];
  savedAction: RunbookActionRecord | null;
  abandonedTelemetry: JsonInputObject | null;
  captureDesktopAnalyticsEvent: CaptureDesktopAnalyticsEvent;
  setEditingRunbook: Dispatch<SetStateAction<RunbookRecord | null>>;
}

interface OpenStepStore {
  editors: Record<string, OpenStepEditorState>;
  initialize: (id: string, editor: OpenStepEditorState) => void;
  update: (id: string, patch: Partial<OpenStepEditorState>) => void;
  dispose: (id: string) => void;
  nudge: (id: string) => void;
  collapse: (id: string) => void;
  requestCollapseFromKey: (id: string) => void;
  requestCollapse: (id: string, target: EventTarget | null) => void;
}

const expandedCardNodes = new Map<string, HTMLDivElement>();
const modelDropdownNodes = new Map<string, HTMLDivElement>();
const openStepStore = create<OpenStepStore>()((set, get) => {
  const collapse = (id: string) => {
    const editor = get().editors[id];
    if (editor === undefined) return;
    const { expandedId } = editor;
    if (editor.runbookId !== null) clearStoredStepDraft(editor.runbookId);
    if (expandedId !== null) {
      if (editor.temporaryIds.includes(expandedId) && editor.abandonedTelemetry !== null) {
        editor.captureDesktopAnalyticsEvent("desktop_runbook_action_draft_abandoned", editor.abandonedTelemetry);
      }
      editor.setEditingRunbook((current) => collapseActionInDraft(current, expandedId, editor.savedAction, editor.temporaryIds.includes(expandedId)));
    }
    get().update(id, {
      temporaryIds: expandedId === null ? editor.temporaryIds : editor.temporaryIds.filter((item) => item !== expandedId),
      expandedId: null, savedAction: null, abandonedTelemetry: null, dirty: false, modelDropdownOpen: false, unsavedNudge: 0,
    });
  };
  const requestCollapseFromKey = (id: string) => {
    const editor = get().editors[id];
    if (editor === undefined) return;
    if (editor.dirty) get().nudge(id);
    else collapse(id);
  };
  return {
    editors: {},
    initialize: (id, editor) => {
      set((state) => ({ editors: { ...state.editors, [id]: editor } }));
    },
    update: (id, patch) => {
      const current = get().editors[id];
      if (current === undefined) return;
      set((state) => ({ editors: { ...state.editors, [id]: { ...current, ...patch } } }));
    },
    dispose: (id) => {
      set((state) => {
        const editors = { ...state.editors };
        Reflect.deleteProperty(editors, id);
        return { editors };
      });
    },
    nudge: (id) => {
      const current = get().editors[id];
      if (current === undefined) return;
      get().update(id, { unsavedNudge: current.unsavedNudge + 1 });
      expandedCardNodes.get(id)?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    },
    collapse,
    requestCollapseFromKey,
    requestCollapse: (id, target) => {
      const editor = get().editors[id];
      if (editor === undefined || !(target instanceof Node)) return;
      if (editor.modelDropdownOpen && modelDropdownNodes.get(id)?.contains(target) === false) get().update(id, { modelDropdownOpen: false });
      if (editor.expandedId !== null && expandedCardNodes.get(id)?.contains(target) === false) requestCollapseFromKey(id);
    },
  };
});

export function useRunbookActionEditorFlow({
  activeRunbook,
  activeEditingRunbook: catalogEditingRunbook,
  setEditingRunbook,
  ipcInvoke,
  captureDesktopAnalyticsEvent,
  replaceRunbook,
  validErrorSourceIds,
  validConnectorActionIdsByConnectorId,
  llmModelOptions = [],
  onActionSaveFailed,
  onActionDeleteFailed,
}: UseRunbookActionEditorFlowOptions) {
  const currentRunbookId = activeRunbook?.id ?? null;
  // One editor per runbook: leaving a runbook disposes its editor, and coming back restores the stored draft.
  const openStepId = `${useId()}:${currentRunbookId ?? ""}`;
  const editor = useStore(openStepStore, (state) => state.editors[openStepId]);
  const hasEditor = editor !== undefined;
  const modelDropdownOpen = editor?.modelDropdownOpen ?? false;
  const [dragRevision, setDragRevision] = useState(0);
  const [runbookAtOpen, setRunbookAtOpen] = useState(activeRunbook);
  if (runbookAtOpen?.id !== activeRunbook?.id) {
    setRunbookAtOpen(activeRunbook);
  }
  const restored = useMemo(() => runbookAtOpen === null ? null : readRestoredActionEditorDraft(runbookAtOpen), [runbookAtOpen]);
  const activeEditingRunbook = useMemo(
    () => hasEditor ? catalogEditingRunbook : mergeDraftWithCatalog(catalogEditingRunbook, restored?.runbook ?? null),
    [catalogEditingRunbook, hasEditor, restored],
  );
  const expandedId = hasEditor ? editor.expandedId : restored?.actionId ?? null;
  const restoredBaseline = restored === null ? null : { id: restored.actionId, snapshot: restored.baseline };
  const draftBaseline = hasEditor ? editor.draftBaseline : restoredBaseline;
  const unsavedNudge = editor?.unsavedNudge ?? 0;
  const restoredTemporaryIds = restored?.isNew === true ? [restored.actionId] : [];
  const temporaryIds = editor?.temporaryIds ?? restoredTemporaryIds;
  const expandedEditingAction = expandedId === null ? undefined : activeEditingRunbook?.actions.find((action) => action.id === expandedId);
  const expandedSavedAction = hasEditor ? editor.savedAction ?? undefined : activeRunbook?.actions.find((action) => action.id === expandedId);
  const expandedDraftDirty = isActionDraftDirty(draftBaseline, expandedEditingAction, expandedSavedAction);
  const [savingActionId, setSavingActionId] = useState<string | null>(null);
  const [logFilterSamples, setLogFilterSamples] = useState<Record<string, string>>({});
  const suppressExpandOnNextClickRef = useRef(false);

  /** Starts the live editor for this runbook. A restored draft moves into the edited runbook with it. */
  const startEditor = () => {
    if (openStepStore.getState().editors[openStepId] !== undefined) return;
    if (restored !== null) setEditingRunbook(activeEditingRunbook);
    let abandonedTelemetry: JsonInputObject | null = null;
    if (restored?.isNew === true && expandedEditingAction !== undefined) {
      abandonedTelemetry = { ...summarizeRunbookTelemetry(restored.runbook), ...summarizeActionTelemetry(expandedEditingAction) };
    }
    openStepStore.getState().initialize(openStepId, {
      runbookId: currentRunbookId,
      expandedId, draftBaseline, unsavedNudge, modelDropdownOpen,
      dirty: expandedDraftDirty, temporaryIds, savedAction: expandedSavedAction ?? null,
      abandonedTelemetry, captureDesktopAnalyticsEvent, setEditingRunbook,
    });
  };
  const updateEditor = (patch: Partial<OpenStepEditorState>) => {
    startEditor();
    openStepStore.getState().update(openStepId, patch);
  };
  /** Forgets the saved or deleted step's draft and closes the step, unless the user has opened another one in the meantime. */
  const closeStep = (actionId: string) => {
    if (currentRunbookId !== null && readStoredStepDraft(currentRunbookId)?.action.id === actionId) clearStoredStepDraft(currentRunbookId);
    if (openStepStore.getState().editors[openStepId]?.expandedId !== actionId) return;
    openStepStore.getState().update(openStepId, {
      expandedId: null, savedAction: null, dirty: false, modelDropdownOpen: false,
      temporaryIds: temporaryIds.filter((id) => id !== actionId),
    });
  };
  const setModelDropdownOpen = (open: boolean) => { updateEditor({ modelDropdownOpen: open }); };

  const actionEditorRootRef = useCallback((node: HTMLDivElement | null) => {
    if (node === null) openStepStore.getState().dispose(openStepId);
  }, [openStepId]);
  const modelDropdownRef = useCallback((node: HTMLDivElement | null) => {
    if (node === null) modelDropdownNodes.delete(openStepId);
    else modelDropdownNodes.set(openStepId, node);
  }, [openStepId]);
  const attachExpandedCard = useCallback((element: HTMLDivElement | null) => {
    if (element === null) {
      expandedCardNodes.delete(openStepId);
      return;
    }
    expandedCardNodes.set(openStepId, element);
    const onMouseDown = (event: MouseEvent) => { openStepStore.getState().requestCollapse(openStepId, event.target); };
    element.ownerDocument.addEventListener("mousedown", onMouseDown);
    return () => {
      element.ownerDocument.removeEventListener("mousedown", onMouseDown);
      expandedCardNodes.delete(openStepId);
    };
  }, [openStepId]);
  const prepareActionEditor = () => {
    if (restored !== null) startEditor();
  };
  const nudgeUnsavedDraft = () => {
    startEditor();
    openStepStore.getState().nudge(openStepId);
  };
  const collapse = () => {
    startEditor();
    openStepStore.getState().collapse(openStepId);
  };
  const requestCollapse = () => {
    startEditor();
    openStepStore.getState().requestCollapseFromKey(openStepId);
  };

  const handleUpdateActionDraft = (updatedAction: RunbookActionRecord) => {
    if (activeEditingRunbook === null || updatedAction.id !== expandedId) return;
    const isNew = temporaryIds.includes(updatedAction.id);
    const dirty = isActionDraftDirty(draftBaseline, updatedAction, expandedSavedAction);
    if (dirty) {
      writeStoredStepDraft(activeEditingRunbook.id, {
        action: updatedAction,
        baseline: draftBaseline?.snapshot ?? JSON.stringify(updatedAction),
        isNew,
        index: activeEditingRunbook.actions.findIndex((item) => item.id === updatedAction.id),
      });
    } else {
      clearStoredStepDraft(activeEditingRunbook.id);
    }
    updateEditor({
      dirty,
      abandonedTelemetry: isNew ? { ...summarizeRunbookTelemetry(activeEditingRunbook), ...summarizeActionTelemetry(updatedAction) } : null,
    });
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

  const canStartStep = (): boolean => {
    // The reply to a running save replaces the steps, so a step opened now would lose its text.
    if (activeEditingRunbook === null || savingActionId !== null) return false;
    if (expandedDraftDirty) {
      nudgeUnsavedDraft();
      return false;
    }
    return true;
  };

  /** Closes the open step so that a new one can start; false when the open step has to stay. */
  const handleRequestAdd = (): boolean => {
    if (!canStartStep()) return false;
    if (expandedId !== null) collapse();
    return true;
  };

  const handleAddActionAt = (insertAt: number, type: RunbookActionType) => {
    if (activeEditingRunbook === null || !canStartStep()) return;

    const newAction = createDraftAction(type);
    const nextEditing = {
      ...activeEditingRunbook,
      actions: [...activeEditingRunbook.actions.slice(0, insertAt), newAction, ...activeEditingRunbook.actions.slice(insertAt)],
    };
    updateEditor({
      expandedId: newAction.id,
      draftBaseline: actionDraftBaseline(newAction),
      unsavedNudge: 0,
      modelDropdownOpen: false,
      temporaryIds: [...temporaryIds, newAction.id],
      dirty: false,
      savedAction: null,
      abandonedTelemetry: { ...summarizeRunbookTelemetry(nextEditing), ...summarizeActionTelemetry(newAction) },
    });
    setEditingRunbook(nextEditing);
    captureDesktopAnalyticsEvent("desktop_runbook_action_draft_started", {
      ...summarizeRunbookTelemetry(activeEditingRunbook),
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
        validConnectorActionIdsByConnectorId,
        llmModelOptions,
      )
    ) {
      return;
    }

    startEditor();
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
      replaceRunbook(updated);
      closeStep(actionId);
      setSavingActionId(null);
      captureDesktopAnalyticsEvent("desktop_runbook_action_saved", {
        ...summarizeRunbookTelemetry(updated),
        ...summarizeActionTelemetry(action),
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
    // A step that was never saved is only here, unless its first save is running.
    if (temporaryIds.includes(actionId) && savingActionId === null) {
      collapse();
      return;
    }
    if (actionId !== expandedId) {
      if (expandedDraftDirty) {
        nudgeUnsavedDraft();
        return;
      }
      collapse();
    }

    const actionToDelete = activeEditingRunbook.actions.find(
      (action) => action.id === actionId,
    );
    startEditor();
    try {
      const updated = await ipcInvoke<RunbookRecord>("runbooks:deleteAction", {
        runbookId: activeEditingRunbook.id,
        actionId,
      });
      // Keeps a step that the user opened and typed in before this reply.
      setEditingRunbook((current) => collapseActionInDraft(current, actionId, null, true));
      replaceRunbook(updated, "keep-actions");
      closeStep(actionId);
      if (actionToDelete !== undefined) {
        captureDesktopAnalyticsEvent("desktop_runbook_action_deleted", {
          ...summarizeRunbookTelemetry(updated),
          ...summarizeActionTelemetry(actionToDelete),
        });
      }
    } catch (error) {
      console.error("Failed to delete runbook action:", error);
      onActionDeleteFailed?.(error);
    }
  };

  const handleReorder = async (nextActions: RunbookActionRecord[]) => {
    if (activeEditingRunbook === null) {
      return;
    }

    startEditor();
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
        ...summarizeRunbookTelemetry(updated),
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
    if (savingActionId !== null) return;
    if (expandedDraftDirty && actionId !== expandedId) {
      nudgeUnsavedDraft();
      return;
    }

    updateEditor({
      expandedId: actionId,
      draftBaseline: actionDraftBaseline(activeEditingRunbook?.actions.find((action) => action.id === actionId)),
      unsavedNudge: 0,
      modelDropdownOpen: false,
      savedAction: activeRunbook?.actions.find((action) => action.id === actionId) ?? null,
      abandonedTelemetry: null,
      dirty: false,
    });
  };

  const handleLogFilterSampleChange = (actionId: string, value: string) => {
    setLogFilterSamples((prev) => ({
      ...prev,
      [actionId]: value,
    }));
  };

  return {
    editingRunbook: activeEditingRunbook,
    expandedId,
    dragRevision,
    expandedCardRef: attachExpandedCard,
    actionEditorRootRef,
    prepareActionEditor,
    modelDropdownOpen,
    modelDropdownRef,
    logFilterSamples,
    handleActionDragEnd,
    handleActionDragStart,
    handleActionCardClick,
    handleAddActionAt,
    handleRequestAdd,
    handleDeleteAction,
    handleLogFilterSampleChange,
    handleSaveAction,
    handleUpdateActionDraft,
    collapse,
    requestCollapse,
    expandedDraftDirty,
    unsavedNudge,
    savingStep: savingActionId !== null,
    setModelDropdownOpen,
  };
}
