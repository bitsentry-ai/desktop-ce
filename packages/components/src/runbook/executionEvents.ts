import { CE_QUERY_KEY_PREFIX } from "../services/ceQueryKeyPrefix";
import type { QueryClient } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";
import type { JsonObject, JsonValue } from "../json.types";
import type { RunbookExecutionRecord, RunbooksServicePort } from "../services/contracts";

type RunResultStatus = RunbookExecutionRecord["status"] | "awaiting_approval";

type StoredResultTraceEntry = JsonValue | { execution: RunbookExecutionRecord | null };
export type StoredResultTraces = Record<string, StoredResultTraceEntry>;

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
export const RESULT_STORAGE_KEYS = new Set([RESULTS_KEY, LEGACY_RESULTS_KEY, RESULT_TRACES_KEY, LEGACY_RESULT_TRACES_KEY]);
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
let rawStoredResultsRaw: string | null | undefined;
let rawStoredTraces: StoredResultTraces | null = null;
let rawStoredTracesRaw: string | null | undefined;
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

function writeAndReadBack(key: string, raw: string): string {
  try {
    localStorage.setItem(key, raw);
    return localStorage.getItem(key) ?? raw;
  } catch {
    return raw;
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

function parseRawTracesObject(raw: string | null): StoredResultTraces {
  if (raw === null || raw.length === 0) return {};
  try {
    return asObjectRecord(JSON.parse(raw)) ?? {};
  } catch {
    return {};
  }
}

function normalizeResultTraces(rawTraces: StoredResultTraces): Record<string, ResultTraceMemory> {
  return Object.fromEntries(Object.entries(rawTraces).map(([key, value]) => {
    const entry = asObjectRecord(value);
    return [key, { execution: entry !== null && isExecutionRecord(entry.execution) ? entry.execution : null }];
  }));
}

function rebuildTraceFragments(rawTraces: StoredResultTraces): Map<string, string> {
  const next = new Map<string, string>();
  for (const [key, value] of Object.entries(rawTraces)) {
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
  let traceMap: Record<string, ResultTraceMemory>;
  if (tracesRaw === nextTracesRaw && snapshot !== null) {
    traceMap = snapshot.traceMap;
  } else {
    const parsedRawTraces = parseRawTracesObject(nextTracesRaw);
    rawStoredTraces = parsedRawTraces;
    rawStoredTracesRaw = nextTracesRaw;
    traceMap = normalizeResultTraces(parsedRawTraces);
  }
  if (resultsRaw !== nextResultsRaw) {
    rawStoredResults = null;
    rawStoredResultsRaw = undefined;
  }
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
  if (rawStoredResults !== null && rawStoredResultsRaw === nextResultsRaw) return rawStoredResults;
  rawStoredResults = loadRawResultRecords(nextResultsRaw);
  rawStoredResultsRaw = nextResultsRaw;
  return rawStoredResults;
}

export function readStoredResultTracesRaw(): StoredResultTraces {
  const nextTracesRaw = storedValue(RESULT_TRACES_KEY, LEGACY_RESULT_TRACES_KEY);
  if (rawStoredTraces !== null && rawStoredTracesRaw === nextTracesRaw) return rawStoredTraces;
  rawStoredTraces = parseRawTracesObject(nextTracesRaw);
  rawStoredTracesRaw = nextTracesRaw;
  return rawStoredTraces;
}

export function writeStoredRunResultsSnapshot(results: unknown[], traces: StoredResultTraces): void {
  const nextResultsRaw = writeAndReadBack(RESULTS_KEY, JSON.stringify(results));
  const nextTracesRaw = writeAndReadBack(RESULT_TRACES_KEY, JSON.stringify(traces));
  resultsRaw = nextResultsRaw;
  tracesRaw = nextTracesRaw;
  rawStoredResults = loadRawResultRecords(nextResultsRaw);
  rawStoredResultsRaw = nextResultsRaw;
  rawStoredTraces = traces;
  rawStoredTracesRaw = nextTracesRaw;
  traceFragments = rebuildTraceFragments(traces);
  traceFragmentsRaw = nextTracesRaw;
  snapshot = { results: loadResults(nextResultsRaw), traceMap: normalizeResultTraces(traces) };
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
    const serializedResults = writeAndReadBack(RESULTS_KEY, JSON.stringify(nextRawResults));
    resultsRaw = serializedResults;
    rawStoredResults = nextRawResults;
    rawStoredResultsRaw = serializedResults;
    nextResults = loadResults(serializedResults);
  }

  const baseRawTraces = readStoredResultTracesRaw();
  if (traceFragmentsRaw !== tracesRaw) {
    traceFragments = rebuildTraceFragments(baseRawTraces);
  }
  const existingRawEntry = asObjectRecord(baseRawTraces[input.resultId]);
  const nextRawEntry: StoredResultTraceEntry = existingRawEntry === null ? { execution: input.execution } : { ...existingRawEntry, execution: input.execution };
  traceFragments.set(input.resultId, `${JSON.stringify(input.resultId)}:${JSON.stringify(nextRawEntry)}`);
  const serializedTraces = writeAndReadBack(RESULT_TRACES_KEY, `{${Array.from(traceFragments.values()).join(",")}}`);
  tracesRaw = serializedTraces;
  traceFragmentsRaw = serializedTraces;
  rawStoredTraces = { ...baseRawTraces, [input.resultId]: nextRawEntry };
  rawStoredTracesRaw = serializedTraces;

  snapshot = {
    results: nextResults,
    traceMap: { ...current.traceMap, [input.resultId]: { execution: input.execution } },
  };
  listeners.forEach((notify) => { notify({ source: "execution-mirror", summaryChanged }); });
}

export function publishRunbookResultsUpdated(update: RunbookResultsUpdate = {}): void {
  snapshot = null;
  rawStoredResults = null;
  rawStoredResultsRaw = undefined;
  rawStoredTraces = null;
  rawStoredTracesRaw = undefined;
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
