import { CE_QUERY_KEY_PREFIX } from "../services/ceQueryKeyPrefix";
import type { QueryClient } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";
import type { JsonObject } from "../json.types";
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
}

interface ResultTraceMemory {
  execution: RunbookExecutionRecord | null;
}

interface ResultHistorySnapshot {
  results: StoredRunResult[];
  traceMap: Record<string, ResultTraceMemory>;
}

export interface RunbookResultsUpdate {
  source?: string;
  summaryChanged?: boolean;
}

const RESULTS_KEY = "bitsentry_results";
const LEGACY_RESULTS_KEY = "bitsentry_investigations";
const RESULT_TRACES_KEY = "bitsentry_result_traces";
const LEGACY_RESULT_TRACES_KEY = "bitsentry_investigation_traces";
const RUN_RESULT_STATUSES = new Set<string>([
  "awaiting_approval", "awaiting_review", "queued", "pending",
  "running", "claim_expired", "completed", "failed", "cancelled",
]);

const listeners = new Set<(update: RunbookResultsUpdate) => void>();
let snapshot: ResultHistorySnapshot | null = null;
let installed = false;
let resultsRaw: string | null | undefined;
let tracesRaw: string | null | undefined;
let rawStoredResults: StoredRunResult[] | null = null;
let traceFragments = new Map<string, string>();
let traceFragmentsRaw: string | null | undefined;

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

function storedValue(key: string, legacy: string): string | null {
  try {
    return localStorage.getItem(key) ?? localStorage.getItem(legacy);
  } catch {
    return null;
  }
}

function writeStorageRaw(key: string, raw: string): boolean {
  try {
    localStorage.setItem(key, raw);
    return true;
  } catch {
    return false;
  }
}

function parseJsonArray(raw: string | null): unknown[] {
  if (raw === null || raw.length === 0) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function loadResults(raw: string | null): StoredRunResult[] {
  return parseJsonArray(raw).flatMap((value) => {
    const result = normalizeStoredResult(value);
    return result === null ? [] : [result];
  });
}

function loadRawResultRecords(raw: string | null): StoredRunResult[] {
  return parseJsonArray(raw).filter((item): item is StoredRunResult => {
    const record = asObjectRecord(item);
    return record !== null && typeof record.id === "string";
  });
}

function loadResultTraces(raw: string | null): Record<string, ResultTraceMemory> {
  if (raw === null || raw.length === 0) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    const record = asObjectRecord(parsed);
    if (record === null) return {};
    return Object.fromEntries(Object.entries(record).map(([key, value]) => {
      const entry = asObjectRecord(value);
      return [key, { execution: entry !== null && isExecutionRecord(entry.execution) ? entry.execution : null }];
    }));
  } catch {
    return {};
  }
}

function rebuildTraceFragments(traceMap: Record<string, ResultTraceMemory>): Map<string, string> {
  const next = new Map<string, string>();
  for (const [key, value] of Object.entries(traceMap)) {
    next.set(key, `${JSON.stringify(key)}:${JSON.stringify(value)}`);
  }
  return next;
}

function syncCacheFromStorage(): ResultHistorySnapshot {
  const nextResultsRaw = storedValue(RESULTS_KEY, LEGACY_RESULTS_KEY);
  const nextTracesRaw = storedValue(RESULT_TRACES_KEY, LEGACY_RESULT_TRACES_KEY);
  if (snapshot !== null && resultsRaw === nextResultsRaw && tracesRaw === nextTracesRaw) {
    return snapshot;
  }
  const results = resultsRaw === nextResultsRaw && snapshot !== null ? snapshot.results : loadResults(nextResultsRaw);
  const traceMap = tracesRaw === nextTracesRaw && snapshot !== null ? snapshot.traceMap : loadResultTraces(nextTracesRaw);
  if (resultsRaw !== nextResultsRaw) rawStoredResults = null;
  resultsRaw = nextResultsRaw;
  tracesRaw = nextTracesRaw;
  snapshot = { results, traceMap };
  return snapshot;
}

export function getRunbookResultHistory(): ResultHistorySnapshot {
  return syncCacheFromStorage();
}

export function readStoredRunResultRecords(): StoredRunResult[] {
  const nextResultsRaw = storedValue(RESULTS_KEY, LEGACY_RESULTS_KEY);
  if (rawStoredResults !== null && resultsRaw === nextResultsRaw) return rawStoredResults;
  rawStoredResults = loadRawResultRecords(nextResultsRaw);
  return rawStoredResults;
}

export function writeStoredRunResultsSnapshot(results: unknown[], traces: Record<string, ResultTraceMemory>): void {
  const nextResultsRaw = JSON.stringify(results);
  const nextTracesRaw = JSON.stringify(traces);
  writeStorageRaw(RESULTS_KEY, nextResultsRaw);
  writeStorageRaw(RESULT_TRACES_KEY, nextTracesRaw);
  resultsRaw = nextResultsRaw;
  tracesRaw = nextTracesRaw;
  rawStoredResults = loadRawResultRecords(nextResultsRaw);
  const normalizedTraces = loadResultTraces(nextTracesRaw);
  traceFragments = rebuildTraceFragments(normalizedTraces);
  traceFragmentsRaw = nextTracesRaw;
  snapshot = { results: loadResults(nextResultsRaw), traceMap: normalizedTraces };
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
    runbookRevisionNumber: existing?.runbookRevisionNumber,
    runbookContextJson: existing?.runbookContextJson,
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
  const current = syncCacheFromStorage();
  const baseResults = readStoredRunResultRecords();
  const existingIndex = baseResults.findIndex((item) => item.id === input.resultId);
  const existing = existingIndex >= 0 ? baseResults[existingIndex] : undefined;
  const nextRecord = buildMirroredResult(input, existing);
  const summaryChanged = !sameStoredSummary(existing, nextRecord);

  let nextResults = current.results;
  if (summaryChanged) {
    let nextRawResults: StoredRunResult[];
    if (existingIndex >= 0) {
      nextRawResults = baseResults.map((item, index) => (index === existingIndex ? nextRecord : item));
    } else {
      nextRawResults = [nextRecord, ...baseResults];
    }
    const serializedResults = JSON.stringify(nextRawResults);
    writeStorageRaw(RESULTS_KEY, serializedResults);
    resultsRaw = serializedResults;
    rawStoredResults = nextRawResults;
    nextResults = loadResults(serializedResults);
  }

  if (traceFragmentsRaw !== tracesRaw) {
    traceFragments = rebuildTraceFragments(current.traceMap);
  }
  const traceEntry: ResultTraceMemory = { execution: input.execution };
  traceFragments.set(input.resultId, `${JSON.stringify(input.resultId)}:${JSON.stringify(traceEntry)}`);
  const serializedTraces = `{${Array.from(traceFragments.values()).join(",")}}`;
  writeStorageRaw(RESULT_TRACES_KEY, serializedTraces);
  tracesRaw = serializedTraces;
  traceFragmentsRaw = serializedTraces;

  snapshot = {
    results: nextResults,
    traceMap: { ...current.traceMap, [input.resultId]: traceEntry },
  };
  listeners.forEach((notify) => { notify({ source: "execution-mirror", summaryChanged }); });
}

export function publishRunbookResultsUpdated(update: RunbookResultsUpdate = {}): void {
  snapshot = null;
  rawStoredResults = null;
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
    const current = syncCacheFromStorage();
    const existing = current.traceMap[event.resultId]?.execution;
    if (existing === event.execution) return;
    snapshot = {
      results: current.results,
      traceMap: { ...current.traceMap, [event.resultId]: { execution: event.execution } },
    };
    listeners.forEach((notify) => { notify({ source: "execution", summaryChanged: false }); });
  });
  return () => {
    stop();
    installed = false;
  };
}

export function useRunbookResultHistory(): ResultHistorySnapshot {
  requireInstaller();
  return useSyncExternalStore(subscribeToRunbookResultsUpdated, getRunbookResultHistory, getRunbookResultHistory);
}
