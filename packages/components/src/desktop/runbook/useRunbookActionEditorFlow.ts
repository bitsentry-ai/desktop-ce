import type { JsonInputObject } from '../../json.types'
import { useCallback, useId, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { create } from "zustand";
import { useStore } from "zustand/react";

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

interface OpenStepEditorState {
  expandedId: string | null;
  draftBaseline: ActionDraftBaseline | null;
  unsavedNudge: number;
  modelDropdownOpen: boolean;
}

interface OpenStepCollapseContext {
  expandedCard: HTMLDivElement | null;
  modelDropdown: HTMLDivElement | null;
  activeRunbook: RunbookRecord | null;
  activeEditingRunbook: RunbookRecord | null;
  temporaryIds: string[];
  setEditingRunbook: Dispatch<SetStateAction<RunbookRecord | null>>;
  setTemporaryIds: Dispatch<SetStateAction<string[]>>;
  captureDesktopAnalyticsEvent: CaptureDesktopAnalyticsEvent;
  summarizeRunbookForTelemetry: (runbook: RunbookRecord) => JsonInputObject;
  summarizeRunbookActionForTelemetry: (action: RunbookActionRecord) => JsonInputObject;
}

interface OpenStepStore {
  editors: Record<string, OpenStepEditorState>;
  update: (id: string, patch: Partial<OpenStepEditorState>) => void;
  dispose: (id: string) => void;
  nudge: (id: string) => void;
  collapse: (id: string) => void;
  requestCollapseFromKey: (id: string) => void;
  requestCollapse: (id: string, target: EventTarget | null) => void;
}

const openStepCollapseContexts = new Map<string, OpenStepCollapseContext>();
const emptyOpenStep = (): OpenStepEditorState => ({ expandedId: null, draftBaseline: null, unsavedNudge: 0, modelDropdownOpen: false });
const openStepStore = create<OpenStepStore>()((set, get) => {
  const collapse = (id: string) => {
    const context = openStepCollapseContexts.get(id);
    const editor = get().editors[id];
    if (context === undefined || editor === undefined) return;
    const { activeEditingRunbook, activeRunbook } = context;
    const { expandedId } = editor;
    get().update(id, { unsavedNudge: 0 });
    if (activeEditingRunbook !== null) clearStoredStepDraft(activeEditingRunbook.id);
    if (activeEditingRunbook === null || expandedId === null) {
      get().update(id, { expandedId: null, modelDropdownOpen: false });
      return;
    }
    if (context.temporaryIds.includes(expandedId)) {
      const abandonedAction = activeEditingRunbook.actions.find((action) => action.id === expandedId);
      context.setTemporaryIds((ids) => ids.filter((item) => item !== expandedId));
      if (abandonedAction !== undefined) {
        context.captureDesktopAnalyticsEvent("desktop_runbook_action_draft_abandoned", {
          ...context.summarizeRunbookForTelemetry(activeEditingRunbook),
          ...context.summarizeRunbookActionForTelemetry(abandonedAction),
        });
      }
      context.setEditingRunbook((previous) => previous === null ? previous : { ...previous, actions: previous.actions.filter((action) => action.id !== expandedId) });
      get().update(id, { expandedId: null, modelDropdownOpen: false });
      return;
    }
    const persistedAction = activeRunbook?.actions.find((action) => action.id === expandedId);
    if (persistedAction !== undefined) {
      context.setEditingRunbook((previous) => {
        if (previous === null) return previous;
        return {
          ...previous,
          actions: previous.actions.map((action) => action.id === expandedId ? { ...persistedAction } : action),
        };
      });
    }
    get().update(id, { expandedId: null, modelDropdownOpen: false });
  };
  const requestCollapseFromKey = (id: string) => {
    const context = openStepCollapseContexts.get(id);
    const editor = get().editors[id];
    if (context === undefined || editor === undefined) return;
    const editing = context.activeEditingRunbook?.actions.find((action) => action.id === editor.expandedId);
    const saved = context.activeRunbook?.actions.find((action) => action.id === editor.expandedId);
    if (isActionDraftDirty(editor.draftBaseline, editing, saved)) get().nudge(id);
    else collapse(id);
  };
  return {
    editors: {},
    update: (id, patch) => {
      const current = get().editors[id] ?? emptyOpenStep();
      set((state) => ({ editors: { ...state.editors, [id]: { ...current, ...patch } } }));
    },
    dispose: (id) => {
      openStepCollapseContexts.delete(id);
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
      openStepCollapseContexts.get(id)?.expandedCard?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    },
    collapse,
    requestCollapseFromKey,
    requestCollapse: (id, target) => {
      const context = openStepCollapseContexts.get(id);
      const editor = get().editors[id];
      if (context === undefined || editor === undefined || !(target instanceof Node)) return;
      if (editor.modelDropdownOpen && context.modelDropdown?.contains(target) === false) get().update(id, { modelDropdownOpen: false });
      if (editor.expandedId !== null && context.expandedCard?.contains(target) === false) requestCollapseFromKey(id);
    },
  };
});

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
  const openStepId = useId();
  const expandedId = useStore(openStepStore, (state) => state.editors[openStepId]?.expandedId ?? null);
  const draftBaseline = useStore(openStepStore, (state) => state.editors[openStepId]?.draftBaseline ?? null);
  const unsavedNudge = useStore(openStepStore, (state) => state.editors[openStepId]?.unsavedNudge ?? 0);
  const modelDropdownOpen = useStore(openStepStore, (state) => state.editors[openStepId]?.modelDropdownOpen ?? false);
  const setExpandedId = useCallback((next: SetStateAction<string | null>) => {
    const current = openStepStore.getState().editors[openStepId]?.expandedId ?? null;
    const expandedId = typeof next === "function" ? next(current) : next;
    openStepStore.getState().update(openStepId, { expandedId, modelDropdownOpen: false });
  }, [openStepId]);
  const setDraftBaseline = useCallback((next: SetStateAction<ActionDraftBaseline | null>) => {
    const current = openStepStore.getState().editors[openStepId]?.draftBaseline ?? null;
    openStepStore.getState().update(openStepId, { draftBaseline: typeof next === "function" ? next(current) : next });
  }, [openStepId]);
  const setUnsavedNudge = useCallback((next: SetStateAction<number>) => {
    const current = openStepStore.getState().editors[openStepId]?.unsavedNudge ?? 0;
    openStepStore.getState().update(openStepId, { unsavedNudge: typeof next === "function" ? next(current) : next });
  }, [openStepId]);
  const setModelDropdownOpen = useCallback((next: SetStateAction<boolean>) => {
    const current = openStepStore.getState().editors[openStepId]?.modelDropdownOpen ?? false;
    openStepStore.getState().update(openStepId, { modelDropdownOpen: typeof next === "function" ? next(current) : next });
  }, [openStepId]);
  const [dragRevision, setDragRevision] = useState(0);
  const [savingActionId, setSavingActionId] = useState<string | null>(null);
  const [temporaryIds, setTemporaryIds] = useState<string[]>([]);
  const modelDropdownRef = useCallback((node: HTMLDivElement | null) => {
    const context = openStepCollapseContexts.get(openStepId);
    if (context !== undefined) context.modelDropdown = node;
  }, [openStepId]);
  const [logFilterSamples, setLogFilterSamples] = useState<
    Record<string, string>
  >({});
  const suppressExpandOnNextClickRef = useRef(false);

  const resetActionEditorState = useCallback(() => {
    setExpandedId(null);
    setDraftBaseline(null);
    setUnsavedNudge(0);
    setTemporaryIds([]);
  }, [setDraftBaseline, setExpandedId, setUnsavedNudge]);

  const [previousRunbookId, setPreviousRunbookId] = useState(activeRunbook?.id);
  if (previousRunbookId !== activeRunbook?.id) {
    setPreviousRunbookId(activeRunbook?.id);
    setDragRevision(0);
    setTemporaryIds([]);
  }

  const captureCollapseContext = (editing = activeEditingRunbook, temporary = temporaryIds) => {
    const existing = openStepCollapseContexts.get(openStepId);
    openStepCollapseContexts.set(openStepId, {
      expandedCard: existing?.expandedCard ?? null,
      modelDropdown: existing?.modelDropdown ?? null,
      activeRunbook, activeEditingRunbook: editing, temporaryIds: temporary,
      setEditingRunbook, setTemporaryIds, captureDesktopAnalyticsEvent,
      summarizeRunbookForTelemetry, summarizeRunbookActionForTelemetry,
    });
  };
  const collapse = () => {
    captureCollapseContext();
    openStepStore.getState().collapse(openStepId);
  };

  const [runbookAtOpen, setRunbookAtOpen] = useState(activeRunbook);
  if (runbookAtOpen?.id !== activeRunbook?.id) setRunbookAtOpen(activeRunbook);

  const actionEditorRootRef = useCallback((node: HTMLDivElement | null) => {
    if (node === null) {
      openStepStore.getState().dispose(openStepId);
      return;
    }
    if (runbookAtOpen === null) return () => { openStepStore.getState().dispose(openStepId); };
    const restored = readRestoredActionEditorDraft(runbookAtOpen);
    if (restored !== null) {
      const temporary = restored.isNew ? [restored.actionId] : [];
      setTemporaryIds(temporary);
      setEditingRunbook(restored.runbook);
      setDraftBaseline({ id: restored.actionId, snapshot: restored.baseline });
      setUnsavedNudge(0);
      setExpandedId(restored.actionId);
    }
    return () => { openStepStore.getState().dispose(openStepId); };
  }, [runbookAtOpen, openStepId, setDraftBaseline, setEditingRunbook, setExpandedId, setUnsavedNudge]);

  const expandedEditingAction =
    expandedId === null ? undefined : activeEditingRunbook?.actions.find((action) => action.id === expandedId);
  const expandedSavedAction =
    expandedId === null ? undefined : activeRunbook?.actions.find((action) => action.id === expandedId);
  const expandedDraftDirty = isActionDraftDirty(draftBaseline, expandedEditingAction, expandedSavedAction);

  const nudgeUnsavedDraft = useCallback(() => { openStepStore.getState().nudge(openStepId); }, [openStepId]);

  /** A click outside the open step, or Escape: closes it, unless that would throw away unsaved edits. */
  const requestCollapse = () => {
    captureCollapseContext();
    openStepStore.getState().requestCollapseFromKey(openStepId);
  };

  const attachExpandedCard = (element: HTMLDivElement | null) => {
    captureCollapseContext();
    const context = openStepCollapseContexts.get(openStepId);
    if (context !== undefined) context.expandedCard = element;
    if (element === null) return undefined;
    const onMouseDown = (event: MouseEvent) => { openStepStore.getState().requestCollapse(openStepId, event.target); };
    element.ownerDocument.addEventListener("mousedown", onMouseDown);
    return () => { element.ownerDocument.removeEventListener("mousedown", onMouseDown); };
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
    if (activeEditingRunbook !== null) {
      captureCollapseContext({
        ...activeEditingRunbook,
        actions: activeEditingRunbook.actions.map((action) => action.id === updatedAction.id ? updatedAction : action),
      });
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
    captureCollapseContext(nextEditing, [...temporaryIds, newAction.id]);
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

    captureCollapseContext();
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
    actionEditorRootRef,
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
