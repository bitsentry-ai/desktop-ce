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
import { cloneRunbook, summarizeRunbookActionForTelemetry as summarizeActionTelemetry, summarizeRunbookForTelemetry as summarizeRunbookTelemetry } from "./runbookRecordHelpers";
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
import type { DesktopRpcChannel } from "@bitsentry-ce/core/features/desktop/desktop-ipc-contract";
import type {
  RunbookActionRecord,
  RunbookRecord,
} from "../../services/contracts";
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
  if (restored === null) return null;
  return {
    runbook: restored,
    actionId: stored.action.id,
    baseline: stored.baseline,
    isNew: stored.isNew,
  };
}

function clearInvalidRestoredActionEditorDraft(runbook: RunbookRecord): void {
  const stored = readStoredStepDraft(runbook.id);
  if (stored !== null && applyStoredStepDraft(runbook, stored) === null) clearStoredStepDraft(runbook.id);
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
const emptyTemporaryIds: string[] = [];
const emptyOpenStep = (): OpenStepEditorState => ({
  runbookId: null, expandedId: null, draftBaseline: null, unsavedNudge: 0, modelDropdownOpen: false,
  dirty: false, temporaryIds: [], savedAction: null, abandonedTelemetry: null,
  captureDesktopAnalyticsEvent: () => undefined, setEditingRunbook: () => undefined,
});
const openStepStore = create<OpenStepStore>()((set, get) => {
  const collapse = (id: string) => {
    const editor = get().editors[id];
    if (editor === undefined) return;
    const { expandedId } = editor;
    get().update(id, { unsavedNudge: 0 });
    if (editor.runbookId !== null) clearStoredStepDraft(editor.runbookId);
    if (expandedId !== null) {
      if (editor.temporaryIds.includes(expandedId) && editor.abandonedTelemetry !== null) {
        editor.captureDesktopAnalyticsEvent("desktop_runbook_action_draft_abandoned", editor.abandonedTelemetry);
      }
      editor.setEditingRunbook((current) => collapseActionInDraft(current, expandedId, editor.savedAction, editor.temporaryIds.includes(expandedId)));
    }
    get().update(id, {
      temporaryIds: expandedId === null ? editor.temporaryIds : editor.temporaryIds.filter((item) => item !== expandedId),
      expandedId: null, savedAction: null, abandonedTelemetry: null, dirty: false, modelDropdownOpen: false,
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
      const current = get().editors[id] ?? emptyOpenStep();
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
  summarizeRunbookForTelemetry,
  summarizeRunbookActionForTelemetry,
  replaceRunbook,
  validErrorSourceIds,
  validPluginActionIdsByPluginId,
  llmModelOptions = [],
  onActionSaveFailed,
}: UseRunbookActionEditorFlowOptions) {
  const openStepId = useId();
  const currentRunbookId = activeRunbook?.id ?? null;
  const hasEditor = useStore(openStepStore, (state) => {
    const editor = state.editors[openStepId];
    return editor !== undefined && editor.runbookId === currentRunbookId;
  });
  const storedExpandedId = useStore(openStepStore, (state) => state.editors[openStepId]?.expandedId ?? null);
  const storedBaseline = useStore(openStepStore, (state) => state.editors[openStepId]?.draftBaseline ?? null);
  const storedUnsavedNudge = useStore(openStepStore, (state) => state.editors[openStepId]?.unsavedNudge ?? 0);
  const modelDropdownOpen = useStore(openStepStore, (state) => state.editors[openStepId]?.modelDropdownOpen ?? false);
  const storedTemporaryIds = useStore(openStepStore, (state) => state.editors[openStepId]?.temporaryIds ?? emptyTemporaryIds);
  const storedSavedAction = useStore(openStepStore, (state) => state.editors[openStepId]?.savedAction ?? null);
  const [runbookAtOpen, setRunbookAtOpen] = useState(activeRunbook);
  if (runbookAtOpen?.id !== activeRunbook?.id) setRunbookAtOpen(activeRunbook);
  const restored = useMemo(() => runbookAtOpen === null ? null : readRestoredActionEditorDraft(runbookAtOpen), [runbookAtOpen]);
  const activeEditingRunbook = useMemo(
    () => hasEditor ? catalogEditingRunbook : mergeDraftWithCatalog(catalogEditingRunbook, restored?.runbook ?? null),
    [catalogEditingRunbook, hasEditor, restored],
  );
  const expandedId = hasEditor ? storedExpandedId : restored?.actionId ?? null;
  const restoredBaseline = restored === null ? null : { id: restored.actionId, snapshot: restored.baseline };
  const draftBaseline = hasEditor ? storedBaseline : restoredBaseline;
  const unsavedNudge = hasEditor ? storedUnsavedNudge : 0;
  const restoredTemporaryIds = restored?.isNew === true ? [restored.actionId] : emptyTemporaryIds;
  const temporaryIds = hasEditor ? storedTemporaryIds : restoredTemporaryIds;
  const expandedEditingAction = expandedId === null ? undefined : activeEditingRunbook?.actions.find((action) => action.id === expandedId);
  const restoredSavedAction = expandedId === null ? undefined : activeRunbook?.actions.find((action) => action.id === expandedId);
  const expandedSavedAction = hasEditor ? storedSavedAction ?? undefined : restoredSavedAction;
  const expandedDraftDirty = isActionDraftDirty(draftBaseline, expandedEditingAction, expandedSavedAction);
  const [dragRevision, setDragRevision] = useState(0);
  const [savingActionId, setSavingActionId] = useState<string | null>(null);
  const [logFilterSamples, setLogFilterSamples] = useState<Record<string, string>>({});
  const suppressExpandOnNextClickRef = useRef(false);

  let restoredAbandonedTelemetry: JsonInputObject | null = null;
  if (expandedId !== null && temporaryIds.includes(expandedId) && activeEditingRunbook !== null && expandedEditingAction !== undefined) {
    restoredAbandonedTelemetry = { ...summarizeRunbookTelemetry(activeEditingRunbook), ...summarizeActionTelemetry(expandedEditingAction) };
  }

  const editorSnapshot = (): OpenStepEditorState => ({
    runbookId: currentRunbookId,
    expandedId, draftBaseline, unsavedNudge, modelDropdownOpen,
    dirty: expandedDraftDirty, temporaryIds, savedAction: expandedSavedAction ?? null,
    abandonedTelemetry: restoredAbandonedTelemetry, captureDesktopAnalyticsEvent, setEditingRunbook,
  });
  const updateEditor = (patch: Partial<OpenStepEditorState>) => {
    const store = openStepStore.getState();
    const current = store.editors[openStepId];
    if (current !== undefined && current.runbookId === currentRunbookId) store.update(openStepId, patch);
    else store.initialize(openStepId, { ...editorSnapshot(), ...patch });
  };
  const setExpandedId = (next: SetStateAction<string | null>) => {
    const value = typeof next === "function" ? next(expandedId) : next;
    updateEditor({ expandedId: value, modelDropdownOpen: false });
  };
  const setDraftBaseline = (next: SetStateAction<ActionDraftBaseline | null>) => {
    updateEditor({ draftBaseline: typeof next === "function" ? next(draftBaseline) : next });
  };
  const setUnsavedNudge = (next: SetStateAction<number>) => {
    updateEditor({ unsavedNudge: typeof next === "function" ? next(unsavedNudge) : next });
  };
  const setTemporaryIds = (next: SetStateAction<string[]>) => {
    updateEditor({ temporaryIds: typeof next === "function" ? next(temporaryIds) : next });
  };
  const setModelDropdownOpen = (next: SetStateAction<boolean>) => {
    updateEditor({ modelDropdownOpen: typeof next === "function" ? next(modelDropdownOpen) : next });
  };
  const resetActionEditorState = () => {
    updateEditor({ expandedId: null, draftBaseline: null, unsavedNudge: 0, temporaryIds: [], savedAction: null, abandonedTelemetry: null, dirty: false, modelDropdownOpen: false });
  };
  const [previousRunbookId, setPreviousRunbookId] = useState(activeRunbook?.id);
  if (previousRunbookId !== activeRunbook?.id) {
    setPreviousRunbookId(activeRunbook?.id);
    setDragRevision(0);
  }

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
    if (runbookAtOpen !== null) clearInvalidRestoredActionEditorDraft(runbookAtOpen);
    if (restored !== null && !hasEditor) {
      setEditingRunbook(activeEditingRunbook);
      updateEditor({});
    }
  };
  const nudgeUnsavedDraft = () => {
    if (!hasEditor) updateEditor({});
    openStepStore.getState().nudge(openStepId);
  };
  const collapse = () => {
    if (!hasEditor) updateEditor({});
    openStepStore.getState().collapse(openStepId);
  };
  const requestCollapse = () => {
    if (!hasEditor) updateEditor({});
    openStepStore.getState().requestCollapseFromKey(openStepId);
  };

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
    updateEditor({ dirty: isActionDraftDirty(draftBaseline, updatedAction, expandedSavedAction) });
    if (activeEditingRunbook !== null && temporaryIds.includes(updatedAction.id)) {
      updateEditor({ abandonedTelemetry: { ...summarizeRunbookTelemetry(activeEditingRunbook), ...summarizeActionTelemetry(updatedAction) } });
    }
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
    const nextEditing = {
      ...activeEditingRunbook,
      actions: [...activeEditingRunbook.actions.slice(0, insertAt), newAction, ...activeEditingRunbook.actions.slice(insertAt)],
    };
    updateEditor({
      dirty: false,
      savedAction: null,
      abandonedTelemetry: { ...summarizeRunbookTelemetry(nextEditing), ...summarizeActionTelemetry(newAction) },
    });
    setDraftBaseline(actionDraftBaseline(newAction));
    setUnsavedNudge(0);
    setTemporaryIds((ids) => [...ids, newAction.id]);
    setEditingRunbook(nextEditing);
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
      updateEditor({ savedAction: null, dirty: false });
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
    updateEditor({ savedAction: null, dirty: false });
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
      updateEditor({ savedAction: null, dirty: false });
      if (actionToDelete !== undefined) {
        captureDesktopAnalyticsEvent("desktop_runbook_action_deleted", {
          ...summarizeRunbookForTelemetry(updated),
          ...summarizeRunbookActionForTelemetry(actionToDelete),
        });
      }
    } catch (error) {
      console.error("Failed to delete runbook action:", error);
      updateEditor({ savedAction: null, dirty: false });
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

    updateEditor({ savedAction: activeRunbook?.actions.find((action) => action.id === actionId) ?? null, abandonedTelemetry: null, dirty: false });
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
