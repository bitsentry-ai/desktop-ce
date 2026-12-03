import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import type { JsonInputObject } from '../../json.types'
import {
  useCallback,
  useMemo,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";

import { preserveDraftActions } from "@bitsentry-ce/core";
import type { DesktopRpcChannel, RunbookRecord } from "../../services";
import { getActiveEditingRunbook, cloneRunbook } from "./runbookRecordHelpers";
import {
  readStoredRunbooks,
  replaceRunbookInList,
  RUNBOOKS_KEY,
} from "./storageHelpers";
import { z } from "zod";

const draftReconcileModeSchema = z.enum([
  "adopt",
  "preserve-actions",
  "keep-actions",
]);

/**
 * How `replaceRunbook` reconciles the open draft with the persisted runbook.
 *
 * `adopt` takes the server's copy wholesale, which is what a save or a delete
 * wants. `preserve-actions` keeps the draft's own action objects so a reorder
 * cannot discard unsaved edits in another card. `keep-actions` keeps the
 * draft's whole action list, including unsaved new actions, for a save that
 * changes only the runbook's metadata.
 */
export type DraftReconcileMode = z.infer<typeof draftReconcileModeSchema>;

type DesktopIpcInvoke = <T>(
  channel: DesktopRpcChannel,
  payload?: unknown,
) => Promise<T>;

type CaptureDesktopAnalyticsEvent = (
  event: string,
  properties?: JsonInputObject,
) => void;

type UseRunbookCatalogFlowOptions = {
  activeId: string | null;
  ipcInvoke: DesktopIpcInvoke;
  captureDesktopAnalyticsEvent: CaptureDesktopAnalyticsEvent;
  summarizeRunbookForTelemetry: (
    runbook: RunbookRecord,
  ) => JsonInputObject;
  navigateToRunbook: (runbookId: string) => void;
  navigateToRunbooks: () => void;
};

const catalogKey = ["desktop-runbook-catalog"] as const;
const emptyCatalog: RunbookRecord[] = [];

function syncRunbooksCache(runbooks: RunbookRecord[]) {
  try {
    localStorage.setItem(RUNBOOKS_KEY, JSON.stringify(runbooks));
  } catch {
    return undefined;
  }
}

let catalogDispatchDepth = 0;

function notifyRunbooksUpdated(runbook?: RunbookRecord) {
  catalogDispatchDepth += 1;
  try {
    window.dispatchEvent(new CustomEvent("bitsentry:runbooks-updated", {
      detail: runbook === undefined ? undefined : { runbook },
    }));
  } finally {
    catalogDispatchDepth -= 1;
  }
}

function isRunbookRecord(value: unknown): value is RunbookRecord {
  if (typeof value !== "object" || value === null) return false;
  return "id" in value && typeof value.id === "string" &&
    "title" in value && typeof value.title === "string" &&
    "description" in value && typeof value.description === "string" &&
    "revisionNumber" in value && typeof value.revisionNumber === "number" &&
    "actions" in value && Array.isArray(value.actions) &&
    "createdAt" in value && typeof value.createdAt === "string" &&
    "updatedAt" in value && typeof value.updatedAt === "string";
}

function readCatalogEvent(event: Event) {
  if (!(event instanceof CustomEvent)) return {};
  const detail: unknown = event.detail;
  if (typeof detail !== "object" || detail === null) return {};
  return {
    source: "source" in detail && typeof detail.source === "string" ? detail.source : undefined,
    runbook: "runbook" in detail && isRunbookRecord(detail.runbook) ? detail.runbook : undefined,
  };
}

let runbookCatalogUpdatesInstalled = false;

export function installRunbookCatalogUpdates(client: QueryClient, onUpdate: (rows: RunbookRecord[]) => void) {
  runbookCatalogUpdatesInstalled = true;
  const handleUpdate = (event: Event) => {
    if (catalogDispatchDepth > 0 || client.getQueryCache().find({ queryKey: catalogKey })?.isActive() !== true) return;
    const detail = readCatalogEvent(event);
    if (detail.source === "catalog") return;
    let rows: RunbookRecord[];
    if (detail.runbook === undefined) rows = readStoredRunbooks();
    else rows = replaceRunbookInList(client.getQueryData(catalogKey) ?? [], detail.runbook);
    client.setQueryData(catalogKey, rows);
    syncRunbooksCache(rows);
    onUpdate(rows);
  };
  window.addEventListener("bitsentry:runbooks-updated", handleUpdate);
  return () => {
    runbookCatalogUpdatesInstalled = false;
    window.removeEventListener("bitsentry:runbooks-updated", handleUpdate);
  };
}

async function readCatalog(client: QueryClient, ipcInvoke: DesktopIpcInvoke, signal: AbortSignal) {
  for (;;) {
    const version = client.getQueryState(catalogKey)?.dataUpdateCount;
    const rows = await ipcInvoke<RunbookRecord[]>("runbooks:list", {});
    if (signal.aborted) return rows;
    if (version === client.getQueryState(catalogKey)?.dataUpdateCount) return rows;
  }
}

export function useRunbookCatalogFlow({
  activeId,
  ipcInvoke,
  captureDesktopAnalyticsEvent,
  summarizeRunbookForTelemetry,
  navigateToRunbook,
  navigateToRunbooks,
}: UseRunbookCatalogFlowOptions) {
  if (!runbookCatalogUpdatesInstalled) throw new Error("installRunbookCatalogUpdates(queryClient, onUpdate) must run at app startup before useRunbookCatalogFlow renders");
  const client = useQueryClient();
  const { data: queriedRunbooks = emptyCatalog, isFetching: loading, refetch } = useQuery({
    queryKey: catalogKey,
    queryFn: ({ signal }) => readCatalog(client, ipcInvoke, signal).catch((error: unknown) => {
      console.error("Failed to load runbooks:", error);
      throw error;
    }),
    gcTime: 0,
    staleTime: Infinity,
    retry: false,
    networkMode: "always",
  });
  const [committedCatalog, setCommittedCatalog] = useState<{ base: RunbookRecord[] | undefined; rows: RunbookRecord[] } | null>(null);
  let runbooks = queriedRunbooks;
  if (committedCatalog !== null && (queriedRunbooks === committedCatalog.base || queriedRunbooks === committedCatalog.rows)) runbooks = committedCatalog.rows;
  const [editingState, setEditingState] = useState<{ activeId: string | null; draft: RunbookRecord | null }>(
    () => ({ activeId, draft: null }),
  );
  const editingRunbook = editingState.draft;
  const setEditingRunbook = useCallback<Dispatch<SetStateAction<RunbookRecord | null>>>((update) => {
    setEditingState((current) => {
      const draft = typeof update === "function" ? update(current.draft) : update;
      if (current.activeId === activeId && current.draft === draft) return current;
      return { activeId, draft };
    });
  }, [activeId]);

  const activeRunbook = useMemo(
    () => runbooks.find((runbook) => runbook.id === activeId) ?? null,
    [activeId, runbooks],
  );
  const activeEditingRunbook = useMemo(
    () => getActiveEditingRunbook(editingRunbook, activeId),
    [activeId, editingRunbook],
  );

  const commitRunbooks = useCallback((rows: RunbookRecord[]) => {
    setCommittedCatalog({ base: queriedRunbooks, rows });
    client.setQueryData(catalogKey, rows);
    syncRunbooksCache(rows);
  }, [client, queriedRunbooks]);

  const refreshRunbooks = useCallback(async () => {
    const result = await refetch({ throwOnError: true });
    return result.data ?? emptyCatalog;
  }, [refetch]);

  const replaceRunbook = useCallback(
    (updated: RunbookRecord, draftMode: DraftReconcileMode = draftReconcileModeSchema.enum.adopt) => {
      const rows = client.getQueryData<RunbookRecord[]>(catalogKey) ?? emptyCatalog;
      const current = rows.find(
        (runbook) => runbook.id === updated.id,
      );
      if (
        current !== undefined &&
        current.revisionNumber > updated.revisionNumber
      )
        return;
      commitRunbooks(replaceRunbookInList(rows, updated));
      setEditingState((current) => {
        const prev = current.draft;
        if (current.activeId !== updated.id) return current;
        if (prev !== null && prev.id !== updated.id) return current;
        if (prev !== null && prev.revisionNumber > updated.revisionNumber) return current;
        let draft: RunbookRecord | null;
        if (draftMode === "preserve-actions") {
          draft = preserveDraftActions(prev, updated);
        } else if (draftMode === "keep-actions" && prev !== null) {
          draft = { ...updated, actions: prev.actions };
        } else {
          draft = cloneRunbook(updated);
        }
        return { ...current, draft };
      });
      // Carries the runbook so listeners reconcile in memory instead of
      // re-reading and re-writing the whole library from localStorage.
      notifyRunbooksUpdated(updated);
    },
    [client, commitRunbooks],
  );

  const handleDeleteSuccess = useCallback(
    (nextRunbooks: RunbookRecord[], nextRunbook: RunbookRecord | null) => {
      commitRunbooks(nextRunbooks);
      if (nextRunbook === null) {
        setEditingRunbook(null);
      } else {
        setEditingRunbook(cloneRunbook(nextRunbook));
      }
      notifyRunbooksUpdated();

      if (nextRunbook !== null) {
        navigateToRunbook(nextRunbook.id);
        return;
      }

      navigateToRunbooks();
    },
    [
      commitRunbooks,
      navigateToRunbook,
      navigateToRunbooks,
      setEditingRunbook,
    ],
  );

  const [previousDraftInputs, setPreviousDraftInputs] = useState({ activeId, runbooks });
  if (previousDraftInputs.activeId !== activeId || previousDraftInputs.runbooks !== runbooks) {
    setPreviousDraftInputs({ activeId, runbooks });
    setEditingState((previous) => {
      const previousDraft = previous.draft;
      let draft: RunbookRecord | null;
      if (activeId === null) draft = null;
      else if (previousDraft !== null && previousDraft.id === activeId) draft = previousDraft;
      else draft = cloneRunbook(runbooks.find((runbook) => runbook.id === activeId) ?? null);
      if (previous.activeId === activeId && previousDraft === draft) return previous;
      return { activeId, draft };
    });
  }

  const handleNew = useCallback(async () => {
    const id = crypto.randomUUID();
    try {
      const created = await ipcInvoke<RunbookRecord>("runbooks:create", {
        id,
        title: "New Runbook",
        description: "",
      });
      commitRunbooks([created, ...(client.getQueryData<RunbookRecord[]>(catalogKey) ?? emptyCatalog)]);
      setEditingRunbook(cloneRunbook(created));
      notifyRunbooksUpdated(created);
      captureDesktopAnalyticsEvent("desktop_runbook_created", {
        ...summarizeRunbookForTelemetry(created),
        creation_source: "manual",
      });
      navigateToRunbook(id);
    } catch (error) {
      console.error("Failed to create runbook:", error);
    }
  }, [
    captureDesktopAnalyticsEvent,
    commitRunbooks,
    ipcInvoke,
    navigateToRunbook,
    client,
    setEditingRunbook,
    summarizeRunbookForTelemetry,
  ]);

  return {
    activeEditingRunbook,
    activeRunbook,
    editingRunbook,
    handleDeleteSuccess,
    handleNew,
    loading,
    refreshRunbooks,
    replaceRunbook,
    runbooks,
    setEditingRunbook,
    syncRunbooksCache,
  } satisfies {
    activeEditingRunbook: RunbookRecord | null;
    activeRunbook: RunbookRecord | null;
    editingRunbook: RunbookRecord | null;
    handleDeleteSuccess: (
      nextRunbooks: RunbookRecord[],
      nextRunbook: RunbookRecord | null,
    ) => void;
    handleNew: () => Promise<void>;
    loading: boolean;
    refreshRunbooks: () => Promise<RunbookRecord[]>;
    replaceRunbook: (
      updated: RunbookRecord,
      draftMode?: DraftReconcileMode,
    ) => void;
    runbooks: RunbookRecord[];
    setEditingRunbook: Dispatch<SetStateAction<RunbookRecord | null>>;
    syncRunbooksCache: (nextRunbooks: RunbookRecord[]) => void;
  };
}
