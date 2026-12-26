import { CE_QUERY_KEY_PREFIX } from "../services/ceQueryKeyPrefix";
import type { QueryClient } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";
import type { JsonObject, JsonValue } from "../json.types";
import type { RunbookExecutionRecord, RunbooksServicePort } from "../services/contracts";

type RunResultStatus = RunbookExecutionRecord["status"] | "awaiting_approval";

export interface StoredRunResult {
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
  idleTimeoutMinutes?: number;
  triggerContext?: RunbookExecutionRecord["triggerContext"];
  stepCount?: number;
  completedStepCount?: number;
  latestStep?: Pick<RunbookExecutionRecord["steps"][number], "order" | "title" | "status">;
}

interface ResultTraceMemory {
  execution: RunbookExecutionRecord | null;
}

interface ResultHistorySnapshot {
  results: StoredRunResult[];
  traceMap: Record<string, ResultTraceMemory>;
}

/**
 * The history as the database hands it over at startup, and as window storage keeps it for a start without one.
 * `resultTraces` has only the transcripts that `getExecution` cannot find. The others are read when a run is opened.
 */
export interface StoredRunHistory {
  results: unknown[];
  resultTraces: JsonObject;
}

export interface RunbookResultsUpdate {
  source?: string;
  summaryChanged?: boolean;
}

const RESULTS_KEY = "bitsentry_results";
const LEGACY_RESULTS_KEY = "bitsentry_investigations";
const RESULT_TRACES_KEY = "bitsentry_result_traces";
const LEGACY_RESULT_TRACES_KEY = "bitsentry_investigation_traces";
export const RESULT_STORAGE_KEYS = new Set([RESULTS_KEY, LEGACY_RESULTS_KEY, RESULT_TRACES_KEY, LEGACY_RESULT_TRACES_KEY]);
const RUN_RESULT_STATUSES = new Set<string>([
  "awaiting_approval", "awaiting_review", "queued", "pending",
  "running", "claim_expired", "completed", "failed", "cancelled",
]);

const listeners = new Set<(update: RunbookResultsUpdate) => void>();
let history: ResultHistorySnapshot | null = null;
let installed = false;

function isRunResultStatus(value: unknown): value is RunResultStatus {
  return typeof value === "string" && RUN_RESULT_STATUSES.has(value);
}

function asObjectRecord(value: unknown): JsonObject | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as JsonObject;
}

function readOptionalString(record: JsonObject, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" ? value : undefined;
}

function isTriggerContext(value: unknown): value is NonNullable<RunbookExecutionRecord["triggerContext"]> {
  return typeof asObjectRecord(value)?.entrypoint === "string";
}

function isLatestStep(value: unknown): value is NonNullable<StoredRunResult["latestStep"]> {
  const step = asObjectRecord(value);
  return typeof step?.order === "number" && typeof step.title === "string" && typeof step.status === "string";
}

function normalizeStoredResult(value: unknown): StoredRunResult | null {
  const record = asObjectRecord(value);
  if (record === null) return null;
  const id = readOptionalString(record, "id");
  const runbookId = readOptionalString(record, "runbookId");
  const runbookTitle = readOptionalString(record, "runbookTitle");
  const startedAt = readOptionalString(record, "startedAt");
  if (id === undefined || runbookId === undefined || runbookTitle === undefined || startedAt === undefined || !isRunResultStatus(record.status)) {
    return null;
  }
  const executionId = readOptionalString(record, "executionId");
  const result: StoredRunResult = {
    id,
    runbookId,
    runbookTitle,
    status: record.status === "running" && executionId === undefined ? "failed" : record.status,
    startedAt,
  };
  if (executionId !== undefined) result.executionId = executionId;
  const incidentThreadId = readOptionalString(record, "incidentThreadId");
  if (incidentThreadId !== undefined) result.incidentThreadId = incidentThreadId;
  const completedAt = readOptionalString(record, "completedAt");
  if (completedAt !== undefined) result.completedAt = completedAt;
  if (typeof record.runbookRevisionNumber === "number") result.runbookRevisionNumber = record.runbookRevisionNumber;
  const contextJson = readOptionalString(record, "runbookContextJson");
  if (contextJson !== undefined) result.runbookContextJson = contextJson;
  const completionReason = readOptionalString(record, "completionReason");
  if (completionReason !== undefined) result.completionReason = completionReason as RunbookExecutionRecord["completionReason"];
  for (const key of ["idleTimeoutMinutes", "stepCount", "completedStepCount"] as const) {
    const count = record[key];
    if (typeof count === "number") result[key] = count;
  }
  if (isTriggerContext(record.triggerContext)) result.triggerContext = record.triggerContext;
  if (isLatestStep(record.latestStep)) result.latestStep = record.latestStep;
  return result;
}

function isExecutionRecord(value: unknown): value is RunbookExecutionRecord {
  const record = asObjectRecord(value);
  return record !== null &&
    typeof record.executionId === "string" &&
    typeof record.runbookId === "string" &&
    typeof record.runbookTitle === "string" &&
    isRunResultStatus(record.status) &&
    typeof record.startedAt === "string" &&
    Array.isArray(record.steps);
}

function readStoredJson(key: string, legacyKey: string): JsonValue {
  try {
    return JSON.parse(localStorage.getItem(key) ?? localStorage.getItem(legacyKey) ?? "null") as JsonValue;
  } catch {
    return null;
  }
}

export function readStoredRunHistory(): StoredRunHistory {
  const results = readStoredJson(RESULTS_KEY, LEGACY_RESULTS_KEY);
  return {
    results: Array.isArray(results) ? results : [],
    resultTraces: asObjectRecord(readStoredJson(RESULT_TRACES_KEY, LEGACY_RESULT_TRACES_KEY)) ?? {},
  };
}

function toHistorySnapshot({ results, resultTraces }: StoredRunHistory): ResultHistorySnapshot {
  return {
    results: results.flatMap((value) => normalizeStoredResult(value) ?? []),
    traceMap: Object.fromEntries(Object.entries(resultTraces).map(([key, value]) => {
      const execution = asObjectRecord(value)?.execution;
      return [key, { execution: isExecutionRecord(execution) ? execution : null }];
    })),
  };
}

export function getRunbookResultHistory(): ResultHistorySnapshot {
  history ??= toHistorySnapshot(readStoredRunHistory());
  return history;
}

/** Later runs stay in memory: the main process saves each one in the database before this window hears of it. */
export function replaceRunbookResultHistory(stored: StoredRunHistory): void {
  history = toHistorySnapshot(stored);
  try {
    localStorage.setItem(RESULT_TRACES_KEY, JSON.stringify(stored.resultTraces));
    localStorage.setItem(RESULTS_KEY, JSON.stringify(stored.results));
  } catch (error) {
    console.warn("[desktop-state] run history not kept in window storage:", error);
  }
}

function sameStoredSummary(existing: StoredRunResult | undefined, next: StoredRunResult): boolean {
  return existing !== undefined &&
    existing.executionId === next.executionId &&
    existing.incidentThreadId === next.incidentThreadId &&
    existing.runbookId === next.runbookId &&
    existing.runbookTitle === next.runbookTitle &&
    existing.status === next.status &&
    existing.startedAt === next.startedAt &&
    existing.completedAt === next.completedAt &&
    existing.completionReason === next.completionReason;
}

function buildMirroredResult(
  input: { resultId: string; executionId: string; incidentThreadId?: string | null; execution: RunbookExecutionRecord },
  existing: StoredRunResult | undefined,
): StoredRunResult {
  const record: StoredRunResult = {
    ...existing,
    id: input.resultId,
    executionId: input.executionId,
    runbookId: input.execution.runbookId,
    runbookTitle: input.execution.runbookTitle,
    status: input.execution.status,
    startedAt: existing?.startedAt ?? input.execution.startedAt,
    completedAt: input.execution.completedAt,
    completionReason: input.execution.completionReason,
  };
  if (input.incidentThreadId !== undefined && input.incidentThreadId !== null) {
    record.incidentThreadId = input.incidentThreadId;
  }
  return record;
}

export function mirrorRunbookExecutionEvent(input: {
  resultId: string;
  executionId: string;
  incidentThreadId?: string | null;
  execution: RunbookExecutionRecord;
}): void {
  const { results, traceMap } = getRunbookResultHistory();
  const existing = results.find((item) => item.id === input.resultId);
  const record = buildMirroredResult(input, existing);
  const summaryChanged = !sameStoredSummary(existing, record);
  let nextResults = results;
  if (existing === undefined) nextResults = [record, ...results];
  else if (summaryChanged) nextResults = results.map((item) => (item === existing ? record : item));
  history = {
    results: nextResults,
    traceMap: { ...traceMap, [input.resultId]: { execution: input.execution } },
  };
  listeners.forEach((notify) => { notify({ source: "execution-mirror", summaryChanged }); });
}

export function publishRunbookResultsUpdated(update: RunbookResultsUpdate = {}): void {
  history = null;
  listeners.forEach((notify) => { notify(update); });
}

export function subscribeToRunbookResultsUpdated(notify: (update: RunbookResultsUpdate) => void): () => void {
  listeners.add(notify);
  return () => { listeners.delete(notify); };
}

function requireInstaller() {
  if (!installed) throw new Error("installRunbookExecutionEvents(runbooks, queryClient) must run at app startup before ResultsPage or useRunbookResults renders");
}

export function installRunbookExecutionEvents(runbooks: RunbooksServicePort, client: QueryClient) {
  installed = true;
  const stop = runbooks.onExecutionEvent((event) => {
    client.setQueryData([CE_QUERY_KEY_PREFIX, "rail-runbook-execution", event.executionId], event.execution);
    const { results, traceMap } = getRunbookResultHistory();
    if (traceMap[event.resultId]?.execution === event.execution) return;
    history = { results, traceMap: { ...traceMap, [event.resultId]: { execution: event.execution } } };
    listeners.forEach((notify) => { notify({ source: "execution", summaryChanged: false }); });
  });
  return () => {
    stop();
    installed = false;
    history = null;
  };
}

export function useRunbookResultHistory(): ResultHistorySnapshot {
  requireInstaller();
  return useSyncExternalStore(subscribeToRunbookResultsUpdated, getRunbookResultHistory, getRunbookResultHistory);
}
