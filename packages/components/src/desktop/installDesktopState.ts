import type { JsonInputObject, JsonObject } from '../json.types'
import type { RefObject } from "react";
import type { RunbookExecutionRecord } from "../services/contracts";
import { publishRunbookTerminalAnalytics } from "./DesktopBetaFeedbackPrompts";
import { publishRunbookCatalogUpdate, subscribeToRunbookCatalogUpdates } from "./runbook/runbookCatalogUpdates";
import {
  mirrorRunbookExecutionEvent,
  readStoredResultTracesRaw,
  readStoredRunResultRecords,
  RESULT_STORAGE_KEYS,
  subscribeToRunbookResultsUpdated,
  writeStoredRunResultsSnapshot,
  type StoredResultTraces,
} from "../runbook/executionEvents";

const RUNBOOKS_KEY = "bitsentry_runbooks";
const RUNBOOK_ANALYTICS_KEY = "bitsentry.analytics.runbookExecutionState";

type IpcInvoke = <T = unknown>(channel: string, ...args: unknown[]) => Promise<T>;
type CaptureDesktopAnalyticsEvent = (event: string, properties?: JsonInputObject) => void;

type ExecutionSnapshotRecord = RunbookExecutionRecord;

interface DesktopProductStateSnapshot {
  runbooks: unknown[];
  results: unknown[];
  resultTraces: StoredResultTraces;
  /** The window's other settings. The app sends them back when it emptied the storage files. */
  windowStorage?: Record<string, string>;
}

interface RunbookExecutionEvent {
  resultId: string;
  executionId: string;
  incidentThreadId?: string | null;
  execution: ExecutionSnapshotRecord;
}

type CommandCategory =
  | "logs" | "process" | "disk" | "network"
  | "database" | "docker" | "kubernetes" | "systemctl" | "custom";

const COMMAND_CATEGORY_PATTERNS: ReadonlyArray<readonly [CommandCategory, RegExp]> = [
  ["logs", /\b(journalctl|tail|grep|awk|sed|less|cat)\b/],
  ["process", /\b(ps|top|htop|pgrep|pidof|kill)\b/],
  ["disk", /\b(df|du|lsblk|mount|free)\b/],
  ["network", /\b(curl|wget|ping|dig|nslookup|ss|netstat|lsof|traceroute)\b/],
  ["database", /\b(psql|mysql|redis-cli|mongo|sqlite3)\b/],
  ["docker", /\b(docker|docker-compose|podman)\b/],
  ["kubernetes", /\b(kubectl|helm)\b/],
  ["systemctl", /\bsystemctl\b/],
];

const TERMINAL_STATUSES = new Set(["completed", "failed", "cancelled"]);
const TERMINAL_EVENT_BY_STATUS = new Map<string, string>([
  ["completed", "runbook_run_completed"],
  ["cancelled", "runbook_run_cancelled"],
]);

function loadJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw === null || raw.length === 0 ? fallback : (JSON.parse(raw) as T);
  } catch {
    return fallback;
  }
}

function saveJson(key: string, value: unknown): boolean {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

function scheduleDesktopStateSync(timerRef: RefObject<number | null>, action: () => Promise<void>): void {
  if (timerRef.current !== null) window.clearTimeout(timerRef.current);
  timerRef.current = window.setTimeout(() => {
    timerRef.current = null;
    void action().catch((error: unknown) => {
      console.error("[desktop-state] sync failed:", error);
    });
  }, 150);
}

/** The database has all of these. Desktop never reads the chats here, and old ones can hold a login. */
const NOT_SETTINGS = new Set([RUNBOOKS_KEY, ...RESULT_STORAGE_KEYS, "bitsentry_incidents", "bitsentry_incident_messages"]);

function readLocalSnapshot(): DesktopProductStateSnapshot {
  return {
    runbooks: loadJson(RUNBOOKS_KEY, []),
    results: readStoredRunResultRecords(),
    resultTraces: readStoredResultTracesRaw(),
    windowStorage: Object.fromEntries(
      Object.entries(localStorage as Record<string, string>).filter(([key]) => !NOT_SETTINGS.has(key)),
    ),
  };
}

function writeLocalSnapshot(snapshot: DesktopProductStateSnapshot): void {
  for (const [key, value] of Object.entries(snapshot.windowStorage ?? {})) localStorage.setItem(key, value);
  saveJson(RUNBOOKS_KEY, snapshot.runbooks);
  writeStoredRunResultsSnapshot(snapshot.results, snapshot.resultTraces);
}

function recordRunbookExecutionForAnalytics(runbookId: string) {
  const state = loadJson<{ runCountsByRunbookId: Record<string, number> }>(RUNBOOK_ANALYTICS_KEY, {
    runCountsByRunbookId: {},
  });
  const nextCount = (state.runCountsByRunbookId[runbookId] ?? 0) + 1;
  saveJson(RUNBOOK_ANALYTICS_KEY, {
    runCountsByRunbookId: { ...state.runCountsByRunbookId, [runbookId]: nextCount },
  });
  return { runbook_run_count: nextCount, runbook_reused: nextCount > 1 };
}

function toDurationMs(startedAt: string, completedAt?: string): number | undefined {
  if (completedAt === undefined || completedAt.length === 0) return undefined;
  const start = new Date(startedAt).getTime();
  const end = new Date(completedAt).getTime();
  return Number.isFinite(start) && Number.isFinite(end) && end >= start ? end - start : undefined;
}

function summarizeExecutionForAnalytics(execution: ExecutionSnapshotRecord) {
  const stepTypes = new Set(execution.steps.map((step) => step.type));
  const statusCounts = { completed: 0, failed: 0, cancelled: 0 };
  for (const step of execution.steps) {
    if (step.status in statusCounts) statusCounts[step.status as keyof typeof statusCounts] += 1;
  }
  return {
    execution_id: execution.executionId,
    runbook_id: execution.runbookId,
    runbook_action_count: execution.steps.length,
    completed_action_count: statusCounts.completed,
    failed_action_count: statusCounts.failed,
    cancelled_action_count: statusCounts.cancelled,
    has_shell_step: stepTypes.has("shell"),
    has_ai_step: stepTypes.has("llm"),
    has_http_step: stepTypes.has("http"),
    has_plugin_step: stepTypes.has("plugin"),
    has_external_source_step: stepTypes.has("external_source"),
    runtime_parameter_count:
      execution.parameterValues === undefined ? 0 : Object.keys(execution.parameterValues).length,
    run_duration_ms: toDurationMs(execution.startedAt, execution.completedAt),
    completion_reason: execution.completionReason,
    status: execution.status,
  };
}

function commandCategoryFromStep(step: ExecutionSnapshotRecord["steps"][number]): CommandCategory | "unknown" {
  let command = "";
  if (typeof step.input === "object" && step.input !== null && !Array.isArray(step.input)) {
    const input = step.input as JsonObject;
    if (typeof input.command === "string") command = input.command.toLowerCase();
  }
  if (command.trim().length === 0) return "unknown";
  return COMMAND_CATEGORY_PATTERNS.find(([, pattern]) => pattern.test(command))?.[0] ?? "custom";
}

function trackStepAnalytics(
  execution: ExecutionSnapshotRecord,
  step: ExecutionSnapshotRecord["steps"][number],
  trackedStepStatuses: Set<string>,
  capture: CaptureDesktopAnalyticsEvent,
): void {
  if (step.status !== "completed" && step.status !== "failed") return;
  const key = `${execution.executionId}:${String(step.order)}:${step.actionId ?? ""}:${step.status}`;
  if (trackedStepStatuses.has(key)) return;
  trackedStepStatuses.add(key);

  const stepProperties = {
    execution_id: execution.executionId,
    runbook_id: execution.runbookId,
    runbook_action_type: step.type,
    runbook_step_order: step.order,
    step_status: step.status,
    step_duration_ms: toDurationMs(step.startedAt ?? "", step.completedAt),
  };
  capture("investigation_action_run", stepProperties);
  if (step.type === "shell") {
    capture("command_run", {
      ...stepProperties,
      command_category: commandCategoryFromStep(step),
      success: step.status === "completed",
    });
  }
  if (step.type === "llm" && step.status === "completed") {
    capture("ai_interpretation_generated", { ...stepProperties, success: true });
  }
}

function trackTerminalExecutionAnalytics(
  execution: ExecutionSnapshotRecord,
  trackedTerminalExecutions: Set<string>,
  capture: CaptureDesktopAnalyticsEvent,
): void {
  if (!TERMINAL_STATUSES.has(execution.status) || trackedTerminalExecutions.has(execution.executionId)) return;
  trackedTerminalExecutions.add(execution.executionId);

  const summary = {
    ...summarizeExecutionForAnalytics(execution),
    ...recordRunbookExecutionForAnalytics(execution.runbookId),
  };
  publishRunbookTerminalAnalytics(summary);
  capture(TERMINAL_EVENT_BY_STATUS.get(execution.status) ?? "runbook_run_failed", summary);
  if (execution.status === "completed" && summary.runbook_reused) {
    capture("runbook_rerun", summary);
  }
}

export interface DesktopStateOptions {
  ipcInvoke: IpcInvoke;
  captureDesktopAnalyticsEvent?: CaptureDesktopAnalyticsEvent;
  subscribeToRunbookExecutionEvents: (callback: (event: RunbookExecutionEvent) => void) => () => void;
  subscribeToRunbookChangeEvents: (callback: () => void) => () => void;
}

export function installDesktopState({
  ipcInvoke,
  captureDesktopAnalyticsEvent = () => {},
  subscribeToRunbookExecutionEvents,
  subscribeToRunbookChangeEvents,
}: DesktopStateOptions) {
  const listeners = new Set<() => void>();
  let ready = false;
  let active = true;
  let unsubscribe: (() => void) | undefined;
  const runbookTimerRef: RefObject<number | null> = { current: null };
  const resultTimerRef: RefObject<number | null> = { current: null };
  const trackedExecutionTerminal = new Set<string>();
  const trackedStepStatus = new Set<string>();

  const syncRunbooks = async () => {
    await ipcInvoke("desktopState:syncRunbooks", { runbooks: loadJson(RUNBOOKS_KEY, []) });
  };
  const syncResults = async () => {
    await ipcInvoke("desktopState:syncResults", {
      results: readStoredRunResultRecords(),
      resultTraces: readStoredResultTracesRaw(),
    });
  };

  async function bootstrap() {
    try {
      const snapshot = await ipcInvoke<DesktopProductStateSnapshot>("desktopState:bootstrap", readLocalSnapshot());
      if (active) writeLocalSnapshot(snapshot);
    } catch (error) {
      console.error("[desktop-state] bootstrap failed:", error);
    }
    if (!active) return;
    unsubscribe = watchWorkspace();
    ready = true;
    listeners.forEach((notify) => { notify(); });
  }

  function watchWorkspace() {
    let refreshSequence = 0;

    const stopRunbookCatalogUpdates = subscribeToRunbookCatalogUpdates((update) => {
      if (update.source === "main-refresh") return;
      scheduleDesktopStateSync(runbookTimerRef, syncRunbooks);
    });
    const stopResultsUpdates = subscribeToRunbookResultsUpdated((update) => {
      if (update.source === "execution-mirror" || update.source === "execution") return;
      scheduleDesktopStateSync(resultTimerRef, syncResults);
    });
    const unsubscribeRunbookExecutions = subscribeToRunbookExecutionEvents((event) => {
      for (const step of event.execution.steps) {
        trackStepAnalytics(event.execution, step, trackedStepStatus, captureDesktopAnalyticsEvent);
      }
      trackTerminalExecutionAnalytics(event.execution, trackedExecutionTerminal, captureDesktopAnalyticsEvent);
      mirrorRunbookExecutionEvent(event);
    });
    const unsubscribeRunbookChanges = subscribeToRunbookChangeEvents(() => {
      const sequence = ++refreshSequence;
      void (async () => {
        try {
          const runbooks = await ipcInvoke<unknown[]>("runbooks:list", {});
          if (!active || sequence !== refreshSequence) return;
          saveJson(RUNBOOKS_KEY, runbooks);
          publishRunbookCatalogUpdate({ source: "main-refresh" });
        } catch (error) {
          console.error("[desktop-state] runbook refresh failed:", error);
        }
      })();
    });

    return () => {
      active = false;
      stopRunbookCatalogUpdates();
      stopResultsUpdates();
      unsubscribeRunbookExecutions();
      unsubscribeRunbookChanges();
      if (runbookTimerRef.current !== null) window.clearTimeout(runbookTimerRef.current);
      if (resultTimerRef.current !== null) window.clearTimeout(resultTimerRef.current);
    };
  }

  void bootstrap();
  return {
    getSnapshot: () => ready,
    subscribe: (notify: () => void) => {
      listeners.add(notify);
      return () => { listeners.delete(notify); };
    },
    dispose: () => {
      active = false;
      unsubscribe?.();
    },
  };
}
