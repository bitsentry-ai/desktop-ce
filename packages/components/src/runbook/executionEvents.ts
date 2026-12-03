import type { QueryClient } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";
import type { RunbookExecutionRecord, RunbooksServicePort } from "../services/contracts";

type RunResultStatus = RunbookExecutionRecord["status"] | "awaiting_approval";

interface StoredRunResult {
  id: string;
  executionId?: string;
  incidentThreadId?: string;
  runbookId: string;
  runbookTitle: string;
  runbookRevisionNumber?: number;
  runbookContextJson?: string;
  status: RunResultStatus;
  startedAt: string;
  completedAt?: string;
  completionReason?: RunbookExecutionRecord["completionReason"];
}

interface ResultTraceMemory {
  execution: RunbookExecutionRecord | null;
}

interface ResultHistorySnapshot {
  results: StoredRunResult[];
  traceMap: Record<string, ResultTraceMemory>;
}

interface RunbookExecutionEvent {
  resultId: string;
  executionId: string;
  incidentThreadId?: string | null;
  execution: RunbookExecutionRecord;
}

const RESULTS_KEY = "bitsentry_results";
const LEGACY_RESULTS_KEY = "bitsentry_investigations";
const RESULT_TRACES_KEY = "bitsentry_result_traces";
const LEGACY_RESULT_TRACES_KEY = "bitsentry_investigation_traces";
const listeners = new Set<() => void>();
let snapshot: ResultHistorySnapshot | null = null;
let installed = false;
let resultsRaw: string | null | undefined;
let tracesRaw: string | null | undefined;

function isRunResultStatus(value: unknown): value is RunResultStatus {
  return value === "awaiting_approval" || value === "queued" || value === "pending" || value === "running" || value === "claim_expired" || value === "completed" || value === "failed" || value === "cancelled";
}

function normalizeStoredResult(value: unknown): StoredRunResult | null {
  if (typeof value !== "object" || value === null) return null;
  if (!("id" in value) || typeof value.id !== "string") return null;
  if (!("runbookId" in value) || typeof value.runbookId !== "string") return null;
  if (!("runbookTitle" in value) || typeof value.runbookTitle !== "string") return null;
  if (!("status" in value) || !isRunResultStatus(value.status)) return null;
  if (!("startedAt" in value) || typeof value.startedAt !== "string") return null;
  const result: StoredRunResult = {
    id: value.id,
    runbookId: value.runbookId,
    runbookTitle: value.runbookTitle,
    status: value.status === "running" && !("executionId" in value) ? "failed" : value.status,
    startedAt: value.startedAt,
  };
  if ("executionId" in value && typeof value.executionId === "string") result.executionId = value.executionId;
  if ("incidentThreadId" in value && typeof value.incidentThreadId === "string") result.incidentThreadId = value.incidentThreadId;
  if ("completedAt" in value && typeof value.completedAt === "string") result.completedAt = value.completedAt;
  return result;
}

function isExecutionRecord(value: unknown): value is RunbookExecutionRecord {
  if (typeof value !== "object" || value === null) return false;
  return "executionId" in value && typeof value.executionId === "string" &&
    "runbookId" in value && typeof value.runbookId === "string" &&
    "runbookTitle" in value && typeof value.runbookTitle === "string" &&
    "status" in value && isRunResultStatus(value.status) &&
    "startedAt" in value && typeof value.startedAt === "string" &&
    "steps" in value && Array.isArray(value.steps);
}

function storedValue(key: string, legacy: string): string | null {
  try {
    return localStorage.getItem(key) ?? localStorage.getItem(legacy);
  } catch {
    return null;
  }
}

function loadResults(raw = storedValue(RESULTS_KEY, LEGACY_RESULTS_KEY)): StoredRunResult[] {
  try {
    if (raw === null) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((value) => {
      const result = normalizeStoredResult(value);
      return result === null ? [] : [result];
    });
  } catch {
    return [];
  }
}

function loadResultTraces(raw = storedValue(RESULT_TRACES_KEY, LEGACY_RESULT_TRACES_KEY)): Record<string, ResultTraceMemory> {
  try {
    if (raw === null) return {};
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed).map(([key, value]) => {
      if (typeof value !== "object" || value === null || !("execution" in value)) return [key, { execution: null }];
      return [key, { execution: isExecutionRecord(value.execution) ? value.execution : null }];
    }));
  } catch {
    return {};
  }
}

export function getRunbookResultHistory(): ResultHistorySnapshot {
  const nextResultsRaw = storedValue(RESULTS_KEY, LEGACY_RESULTS_KEY);
  const nextTracesRaw = storedValue(RESULT_TRACES_KEY, LEGACY_RESULT_TRACES_KEY);
  if (snapshot === null || resultsRaw !== nextResultsRaw || tracesRaw !== nextTracesRaw) {
    resultsRaw = nextResultsRaw;
    tracesRaw = nextTracesRaw;
    snapshot = { results: loadResults(nextResultsRaw), traceMap: loadResultTraces(nextTracesRaw) };
  }
  return snapshot;
}

const resultsUpdated = () => {
  snapshot = null;
  listeners.forEach((notify) => { notify(); });
};

function subscribe(notify: () => void) {
  listeners.add(notify);
  if (listeners.size === 1) window.addEventListener("bitsentry:results-updated", resultsUpdated);
  return () => {
    listeners.delete(notify);
    if (listeners.size === 0) window.removeEventListener("bitsentry:results-updated", resultsUpdated);
  };
}

function mergeExecutionEventIntoResults(previous: StoredRunResult[], event: RunbookExecutionEvent): StoredRunResult[] {
  const { resultId, executionId, incidentThreadId, execution } = event;
  const existing = previous.find((item) => item.id === resultId);
  if (existing === undefined) {
    return [{
      id: resultId,
      executionId,
      incidentThreadId: incidentThreadId ?? undefined,
      runbookId: execution.runbookId,
      runbookTitle: execution.runbookTitle,
      status: execution.status,
      startedAt: execution.startedAt,
      completedAt: execution.completedAt,
      completionReason: execution.completionReason,
    }, ...previous];
  }
  return previous.map((result) => {
    if (result.id !== resultId) return result;
    return {
      ...result,
      executionId,
      incidentThreadId: incidentThreadId ?? result.incidentThreadId,
      runbookId: execution.runbookId,
      runbookTitle: execution.runbookTitle,
      status: execution.status,
      startedAt: result.startedAt.length === 0 ? execution.startedAt : result.startedAt,
      completedAt: execution.completedAt ?? result.completedAt,
      completionReason: execution.completionReason ?? result.completionReason,
    };
  });
}

function requireInstaller() {
  if (!installed) throw new Error("installRunbookExecutionEvents(runbooks, queryClient) must run at app startup before ResultsPage or useRunbookResults renders");
}

export function installRunbookExecutionEvents(runbooks: RunbooksServicePort, client: QueryClient) {
  installed = true;
  const stop = runbooks.onExecutionEvent((event) => {
    client.setQueryData(["rail-runbook-execution", event.executionId], event.execution);
    const current = getRunbookResultHistory();
    resultsRaw = storedValue(RESULTS_KEY, LEGACY_RESULTS_KEY);
    tracesRaw = storedValue(RESULT_TRACES_KEY, LEGACY_RESULT_TRACES_KEY);
    snapshot = {
      results: mergeExecutionEventIntoResults(current.results, event),
      traceMap: { ...current.traceMap, [event.resultId]: { execution: event.execution } },
    };
    listeners.forEach((notify) => { notify(); });
  });
  return () => {
    stop();
    installed = false;
  };
}

export function useRunbookResultHistory(): ResultHistorySnapshot {
  requireInstaller();
  return useSyncExternalStore(subscribe, getRunbookResultHistory, getRunbookResultHistory);
}

export function requireRunbookExecutionEvents() {
  requireInstaller();
}
