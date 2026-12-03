import { useQuery, QueryClient } from "@tanstack/react-query";
import { useActionPermissions } from "../services/context";
import {
  useMemo,
  useSyncExternalStore,
  useState,
  type ReactNode,
} from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import {
  AlertCircle,
  ArrowLeft,
  BookOpen,
  Bot,
  Database,
  FileText,
  Globe,
  History,
  Loader2,
  Puzzle,
  ScanSearch,
  ShieldCheck,
  Terminal,
  X,
} from "lucide-react";
import Navbar from "../layout/Navbar";
import TopBar from "../layout/TopBar";
import { cn } from "../lib/utils";
import { StructuredOutputDisplay } from "./StructuredOutputDisplay";
import { RunOutputBlock } from "./RunOutputBlock";
import {
  ResultsDetailPanels,
  ResultsPanelHeader,
  type ResultsPanelId,
} from "./ResultsDetailPanels";
import { FinalOutputPreview } from "./FinalOutputPreview";
import { RunOutcomeLine } from "./RunOutcomeLine";
import { describeRunOutcome } from "./runOutcome";
import {
  RESULTS_STEP_TITLE_CLASS,
  resultsStepCardClass,
  resultsStepStatusClass,
} from "./resultsStepStyles";
import { stringifyForOutput } from "./runOutputFormat";
import { StreamDeltaInspector } from "../chat/StreamDeltaInspector";
import type {
  RunbookActionType,
  RunbookExecutionRecord,
  RunbookExecutionStepRecord,
} from "../services/contracts";
import { useRunbooksService } from "../services/hooks";
import { useTranslation } from "@bitsentry-ce/i18n";
import { actionTypeLabel, stepStatusLabel } from "./stepLabels";

type RunResultStatus =
  | "awaiting_approval"
  | "queued"
  | "pending"
  | "running"
  | "claim_expired"
  | "completed"
  | "failed"
  | "cancelled";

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

type RunbookExecutionEvent = {
  resultId: string;
  executionId: string;
  incidentThreadId?: string | null;
  execution: RunbookExecutionRecord;
};

function mergeExecutionEventIntoResults(
  previous: StoredRunResult[],
  event: RunbookExecutionEvent,
): StoredRunResult[] {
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

const RESULTS_KEY = "bitsentry_results";
const LEGACY_RESULTS_KEY = "bitsentry_investigations";
const RESULT_TRACES_KEY = "bitsentry_result_traces";
const LEGACY_RESULT_TRACES_KEY = "bitsentry_investigation_traces";
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isUuid(value: string | undefined): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

function loadResults(): StoredRunResult[] {
  try {
    const raw =
      localStorage.getItem(RESULTS_KEY) ??
      localStorage.getItem(LEGACY_RESULTS_KEY);
    if (raw === null) return [];
    const parsed = JSON.parse(raw) as StoredRunResult[];
    return parsed.map((item) => {
      if (item.status === "running" && item.executionId === undefined) {
        return { ...item, status: "failed" };
      }

      return item;
    });
  } catch {
    return [];
  }
}

function loadResultTraces(): Record<string, ResultTraceMemory> {
  try {
    const raw =
      localStorage.getItem(RESULT_TRACES_KEY) ??
      localStorage.getItem(LEGACY_RESULT_TRACES_KEY);
    if (raw === null) return {};
    const parsed = JSON.parse(raw) as Record<
      string,
      { execution?: RunbookExecutionRecord | null }
    >;
    return Object.fromEntries(
      Object.entries(parsed).map(([key, value]) => [
        key,
        {
          execution: value?.execution ?? null,
        },
      ]),
    );
  } catch {
    return {};
  }
}

const RUN_RESULT_STATUSES = new Set<string>([
  "queued",
  "pending",
  "running",
  "claim_expired",
  "completed",
  "failed",
  "cancelled",
]);

// The stored result is only a mirror of what this window has seen. Whenever an
// execution snapshot is available it is the authoritative record of the run,
// so a stale mirror can never show a finished run as still going.
function effectiveStatus(
  result: { status: RunResultStatus },
  execution: RunbookExecutionRecord | null | undefined,
): RunResultStatus {
  const status = execution?.status;
  if (typeof status === "string" && RUN_RESULT_STATUSES.has(status)) {
    return status as RunResultStatus;
  }

  return result.status;
}

function effectiveCompletedAt(
  result: { completedAt?: string },
  execution: RunbookExecutionRecord | null | undefined,
): string | undefined {
  if (execution != null) {
    return execution.completedAt;
  }

  return result.completedAt;
}

function statusLabel(status: RunResultStatus): string {
  switch (status) {
    case "awaiting_approval":
      return "Awaiting approval";
    case "queued":
      return "Queued";
    case "pending":
      return "Pending";
    case "running":
      return "Running";
    case "claim_expired":
      return "Claim expired";
    case "completed":
      return "Completed";
    case "failed":
      return "Failed";
    case "cancelled":
      return "Cancelled";
  }
}

function statusClass(status: RunResultStatus | "skipped"): string {
  switch (status) {
    case "queued":
      return "bg-[hsl(var(--info)/0.1)] text-[hsl(var(--info-text))]";
    case "pending":
      return "bg-[hsl(var(--info)/0.1)] text-[hsl(var(--info-text))]";
    case "awaiting_approval":
    case "running":
      return "bg-[hsl(var(--warning)/0.12)] text-[hsl(var(--warning-text))]";
    case "claim_expired":
      return "bg-[hsl(var(--destructive)/0.1)] text-[hsl(var(--destructive-text))]";
    case "completed":
      return "bg-[hsl(var(--success)/0.1)] text-[hsl(var(--success-text))]";
    case "failed":
      return "bg-destructive/15 text-destructive";
    case "skipped":
    case "cancelled":
      return "bg-muted text-muted-foreground";
  }
}

function formatIdleTimeoutMinutes(value: number | undefined): string | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  if (value === 0) return "None";
  return `${String(value)}m`;
}

function cancellationReasonMessage(
  execution: RunbookExecutionRecord | null | undefined,
): string | null {
  if (execution?.completionReason !== "idle_timeout") return null;
  const timeout = formatIdleTimeoutMinutes(execution.idleTimeoutMinutes) ?? "the configured idle window";
  return `Cancelled after ${timeout} without execution activity`;
}

function executionSource(execution: RunbookExecutionRecord | null | undefined) {
  if (execution?.source === "agent") {
    return "agent";
  }

  return "manual";
}

function sourceLabel(execution: RunbookExecutionRecord | null | undefined) {
  if (executionSource(execution) === "agent") {
    return "Agent";
  }

  return "Manual";
}

function sourceClass(execution: RunbookExecutionRecord | null | undefined) {
  if (executionSource(execution) === "agent") {
    return "border-primary/25 bg-[hsl(var(--success)/0.12)] text-[hsl(var(--success-text))]";
  }

  return "border-border bg-muted/60 text-muted-foreground";
}

function startedByLabel(execution: RunbookExecutionRecord | null | undefined) {
  if (executionSource(execution) === "agent") {
    return "Started by agent";
  }

  return "Started manually";
}

function entrypointLabel(execution: RunbookExecutionRecord | null | undefined) {
  switch (execution?.triggerContext?.entrypoint) {
    case "runbooks":
      return "From Runbooks";
    case "incident_detail":
      return "From Incident Detail";
    case "incident_workspace":
      return "From Incident Workspace";
    case "diagnosis":
      return "From Diagnosis";
    default:
      return null;
  }
}

function typeIcon(type: RunbookActionType, stage: unknown) {
  if (type === "diagnosis") {
    if (stage === "verify" || stage === "Verifying Diagnosis") return ShieldCheck;
    if (stage === "recommend" || stage === "Generating Recommendation") return FileText;
  }
  switch (type) {
    case "shell":
      return Terminal;
    case "llm":
      return Bot;
    case "http":
      return Globe;
    case "plugin":
      return Puzzle;
    case "external_source":
      return AlertCircle;
    case "telemetry_existing_entry":
      return BookOpen;
    case "data_source_query":
      return Database;
    case "telemetry_ingest":
      return Loader2;
    case "diagnosis":
      return ScanSearch;
    default:
      return AlertCircle;
  }
}

// The last completed step with output holds the run's final output.
function finalOutputStep(
  execution: RunbookExecutionRecord | null,
): RunbookExecutionStepRecord | null {
  if (execution === null) return null;
  return (
    [...execution.steps]
      .reverse()
      .find(
        (step) =>
          step.status === "completed" &&
          step.output !== undefined &&
          step.output.length > 0,
      ) ?? null
  );
}

function stepsProgressOf(
  execution: RunbookExecutionRecord | null | undefined,
): { completed: number; total: number } | undefined {
  if (execution === null || execution === undefined) return undefined;
  return {
    completed: execution.steps.filter((step) => step.status === "completed").length,
    total: execution.steps.length,
  };
}

function stepSelectionKey(step: RunbookExecutionStepRecord): string {
  let actionPart: string = step.type;
  if (step.actionId !== undefined && step.actionId.length > 0) {
    actionPart = step.actionId;
  }

  return `${String(step.order)}:${actionPart}:${step.title}`;
}

function executionParameterSummary(
  execution: RunbookExecutionRecord | null | undefined,
): string | null {
  const parameterValues = execution?.parameterValues;
  if (parameterValues === undefined) return null;

  const entries = Object.entries(parameterValues)
    .filter(([, value]) => typeof value === "string" && value.trim().length > 0)
    .slice(0, 2);

  if (entries.length === 0) return null;
  return entries.map(([key, value]) => `${key}=${value}`).join(" • ");
}

function sortResults(list: StoredRunResult[]): StoredRunResult[] {
  return [...list].sort(
    (left, right) =>
      new Date(right.startedAt).getTime() - new Date(left.startedAt).getTime(),
  );
}

function SummaryPanel({
  result,
  execution,
  onViewOutput,
}: {
  result: StoredRunResult;
  execution: RunbookExecutionRecord | null;
  onViewOutput: (step: RunbookExecutionStepRecord) => void;
}) {
  const { t } = useTranslation();
  const completedSteps =
    execution?.steps.filter((step) => step.status === "completed").length ?? 0;
  const failedStep =
    execution?.steps.find((step) => step.status === "failed") ?? null;
  const finalStep = finalOutputStep(execution);
  const parameterText = stringifyForOutput(execution?.parameterValues);
  const sourceText = sourceLabel(execution);
  const sourceDetailText = startedByLabel(execution);
  const surfaceText = entrypointLabel(execution);
  const idleTimeoutText = formatIdleTimeoutMinutes(execution?.idleTimeoutMinutes);
  const idleCancellationMessage = cancellationReasonMessage(execution);

  let surfaceContent: ReactNode = null;
  if (surfaceText !== null) {
    surfaceContent = (
      <div className="text-xs text-muted-foreground">{surfaceText}</div>
    );
  }

  const resolvedStatus = effectiveStatus(result, execution);
  const resolvedCompletedAt = effectiveCompletedAt(result, execution);
  let completedAtContent: ReactNode = null;
  if (resolvedCompletedAt !== undefined) {
    completedAtContent = (
      <div className="text-xs text-muted-foreground">
        {t("common.results.completed")}{" "}
        {new Date(resolvedCompletedAt).toLocaleString()}
      </div>
    );
  }

  let idleTimeoutContent: ReactNode = null;
  if (idleTimeoutText !== null) {
    idleTimeoutContent = (
      <div className="rounded-lg border border-border bg-muted/20 p-3">
        <div className="text-xs font-medium uppercase tracking-[0.06em] text-muted-foreground">
          {t("runbooks.results.idleTimeout")}
        </div>
        <div className="mt-1 font-medium">{idleTimeoutText}</div>
      </div>
    );
  }

  let idleCancellationContent: ReactNode = null;
  if (idleCancellationMessage !== null) {
    idleCancellationContent = (
      <div className="rounded-lg border border-border bg-muted/40 p-3 text-sm text-foreground">
        {idleCancellationMessage}
      </div>
    );
  }

  let failedStepContent: ReactNode = null;
  if (failedStep !== null) {
    let failedStepTitle = t("common.incidentArtifactsRail.stepNumber", {
      order: failedStep.order,
    });
    if (failedStep.title.length > 0) {
      failedStepTitle = failedStep.title;
    }

    failedStepContent = (
      <div className="rounded-lg border border-destructive/20 bg-destructive/5 p-3 text-sm text-destructive">
        <div className="font-medium">{failedStepTitle}</div>
        <div className="mt-1 whitespace-pre-wrap text-xs">{failedStep.error}</div>
      </div>
    );
  }

  let finalOutputEmptyMessage = t(
    "common.results.noCompletedStepOutputAvailable",
  );
  if (resolvedStatus === "running") {
    finalOutputEmptyMessage = t("common.results.executionIsStillRunning");
  }

  return (
    <div data-tour="results-summary" className="flex h-full flex-col">
      <ResultsPanelHeader>{t("common.results.summary")}</ResultsPanelHeader>
      <div className="flex-1 space-y-4 overflow-y-auto px-4 py-4 text-sm">
        <RunOutcomeLine
          outcome={describeRunOutcome(
            {
              status: resolvedStatus,
              steps: execution?.steps ?? null,
              completedSteps,
              totalSteps: execution?.steps.length ?? 0,
              startedAt: result.startedAt,
              completedAt: resolvedCompletedAt,
            },
            t,
          )}
        />
        <div className="space-y-1">
          <div className="text-xs font-medium uppercase tracking-[0.06em] text-muted-foreground">
            {t("common.results.runbook")}
          </div>
          <div className="break-words text-[15px] font-semibold leading-[22px] tracking-[-0.01em] text-foreground">
            {result.runbookTitle}
          </div>
          <div className="text-xs text-muted-foreground">
            {sourceDetailText} {new Date(result.startedAt).toLocaleString()}
          </div>
          {surfaceContent}
          {completedAtContent}
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div className="rounded-lg border border-border bg-muted/20 p-3">
            <div className="text-xs font-medium uppercase tracking-[0.06em] text-muted-foreground">
              {t("runbooks.results.source")}
            </div>
            <div className="mt-1 font-medium">{sourceText}</div>
          </div>
          {idleTimeoutContent}
        </div>

        {idleCancellationContent}
        {failedStepContent}

        <div className="space-y-2">
          <div className="text-xs font-medium uppercase tracking-[0.06em] text-muted-foreground">
            {t("common.results.executionParameters")}
          </div>
          <RunOutputBlock
            value={parameterText}
            emptyMessage={t("common.results.noRuntimeParameterValuesCaptured")}
          />
        </div>

        <FinalOutputPreview
          output={finalStep?.output ?? ""}
          emptyMessage={finalOutputEmptyMessage}
          onViewOutput={() => {
            if (finalStep !== null) onViewOutput(finalStep);
          }}
        />
      </div>
    </div>
  );
}

function StepsPanel({
  execution,
  selectedStepKey,
  onSelect,
}: {
  execution: RunbookExecutionRecord | null;
  selectedStepKey: string | null;
  onSelect: (stepKey: string) => void;
}) {
  const { t } = useTranslation();
  return (
    <div data-tour="results-steps" className="flex h-full flex-col">
      <ResultsPanelHeader>{t("common.results.steps")}</ResultsPanelHeader>
      <div className="flex-1 space-y-2 overflow-y-auto px-4 py-4">
        {execution?.steps.map((step) => {
          const Icon = typeIcon(step.type, step.metadata?.stage ?? step.metadata?.currentActionLabel);
          const stepKey = stepSelectionKey(step);
          const isSelected = selectedStepKey === stepKey;
          let stepTitle = t("common.incidentArtifactsRail.stepNumber", {
            order: step.order,
          });
          if (step.title.length > 0) {
            stepTitle = step.title;
          }

          let stepErrorContent: ReactNode = null;
          if (step.error !== undefined && step.error.length > 0) {
            stepErrorContent = (
              <div className="mt-2 truncate text-xs text-destructive">
                {step.error}
              </div>
            );
          }

          return (
            <button
              key={stepKey}
              aria-pressed={isSelected}
              onClick={() => { onSelect(stepKey); }}
              title={stepTitle}
              className={resultsStepCardClass(isSelected)}
            >
              <div className="flex items-start gap-2">
                <span className="mt-0.5 shrink-0 text-xs font-mono leading-4 text-muted-foreground">
                  {step.order}
                </span>
                <Icon
                  size={13}
                  aria-hidden="true"
                  className="mt-[3px] shrink-0 text-muted-foreground"
                />
                <span className={RESULTS_STEP_TITLE_CLASS}>{stepTitle}</span>
              </div>
              <div className="mt-1.5 flex items-center gap-2 text-xs text-muted-foreground">
                <span>{actionTypeLabel(t, step.type)}</span>
                <span aria-hidden="true">·</span>
                <span className={resultsStepStatusClass(step.status)}>
                  {stepStatusLabel(t, step.status)}
                </span>
              </div>
              {stepErrorContent}
            </button>
          );
        })}
        {!execution && (
          <p className="text-[13px] leading-[18px] text-muted-foreground">
            {t("common.results.waitingForExecutionState")}
          </p>
        )}
      </div>
    </div>
  );
}

function OutputPanel({ step }: { step: RunbookExecutionStepRecord | null }) {
  const { t } = useTranslation();
  const inputText = stringifyForOutput(step?.input);
  let content: ReactNode = (
    <p className="text-[13px] leading-[18px] text-muted-foreground">
      {t("common.results.selectAStepToInspect")}
    </p>
  );
  if (step !== null) {
    let stepTitle = t("common.incidentArtifactsRail.stepNumber", {
      order: step.order,
    });
    if (step.title.length > 0) {
      stepTitle = step.title;
    }

    let errorContent: ReactNode = null;
    if (step.error !== undefined && step.error.length > 0) {
      errorContent = (
        <div className="rounded-lg border border-destructive/20 bg-destructive/5 p-3 text-xs whitespace-pre-wrap text-destructive">
          {step.error}
        </div>
      );
    }

    let outputEmptyMessage = t("common.results.noOutputCapturedForThis");
    if (step.status === "running") {
      outputEmptyMessage = t("common.results.thisStepIsStillProducing");
    }

    content = (
      <div className="min-w-0 space-y-3">
        <div>
          <div className="text-sm font-medium">{stepTitle}</div>
          <div className="mt-1 text-xs text-muted-foreground">
            {actionTypeLabel(t, step.type)} · {stepStatusLabel(t, step.status)}
          </div>
        </div>
        <div>
          <div className="mb-2 text-xs font-medium uppercase tracking-[0.06em] text-muted-foreground">
            {t("common.results.input")}
          </div>
          <RunOutputBlock
            value={inputText}
            emptyMessage={t("common.results.noInputMetadataCaptured")}
          />
        </div>
        {errorContent}
        <div>
          <div className="mb-2 text-xs font-medium uppercase tracking-[0.06em] text-muted-foreground">
            {t("common.results.output_2")}
          </div>
          <RunOutputBlock
            value={step.output ?? ""}
            emptyMessage={outputEmptyMessage}
          />
        </div>
        <StreamDeltaInspector deltas={step.streamDeltas} />
        <StructuredOutputDisplay
          collapsed
          metadata={step.metadata}
          structuredOutput={step.structuredOutput}
        />
      </div>
    );
  }

  return (
    <div data-tour="results-output" className="flex h-full flex-col">
      <ResultsPanelHeader>{t("common.results.output")}</ResultsPanelHeader>
      <div className="min-w-0 flex-1 overflow-y-auto px-4 py-4">
        {content}
      </div>
    </div>
  );
}

function ResultsList({
  results,
  traceMap,
  emptyMessage,
  onSelect,
}: {
  results: StoredRunResult[];
  traceMap?: Record<string, ResultTraceMemory>;
  emptyMessage: string;
  onSelect: (resultId: string) => void;
}) {
  const { t } = useTranslation();
  if (results.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center gap-3 py-24 text-center text-muted-foreground">
        <FileText size={36} className="opacity-25" />
        <p className="text-sm">{emptyMessage}</p>
      </div>
    );
  }

  return (
    <div className="divide-y divide-border overflow-hidden rounded-lg border border-border">
      {results.map((result) => {
        const execution = traceMap?.[result.id]?.execution ?? null;
        const parameterSummary = executionParameterSummary(execution);
        const rowStatus = effectiveStatus(result, execution);
        const rowCompletedAt = effectiveCompletedAt(result, execution);
        let completedAtContent: ReactNode = null;
        if (rowCompletedAt !== undefined) {
          completedAtContent = (
            <>
              <span aria-hidden="true">•</span>
              <span>
                {t("common.results.completed_3")}{" "}
                {new Date(rowCompletedAt).toLocaleString()}
              </span>
            </>
          );
        }

        let parameterSummaryContent: ReactNode = null;
        if (parameterSummary !== null) {
          parameterSummaryContent = (
            <div className="mt-1 text-xs text-muted-foreground">
              {parameterSummary}
            </div>
          );
        }

        return (
          <button
            key={result.id}
            onClick={() => { onSelect(result.id); }}
            className="flex w-full items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-muted/50"
          >
            <FileText size={14} className="shrink-0 text-muted-foreground" />
            <div className="min-w-0 flex-1">
              <div className="truncate text-sm font-medium">
                {result.runbookTitle}
                <span className="ml-2 font-mono text-xs font-normal text-muted-foreground">
                  {result.id.slice(0, 8)}
                </span>
              </div>
              <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                <span>
                  {t("common.results.started_2")}{" "}
                  {new Date(result.startedAt).toLocaleString()}
                </span>
                {completedAtContent}
              </div>
              {parameterSummaryContent}
            </div>
            <span
              className={cn(
                "rounded-full border px-2 py-0.5 text-xs font-medium",
                sourceClass(execution),
              )}
            >
              {sourceLabel(execution)}
            </span>
            <span
              className={cn(
                "rounded-full px-2 py-0.5 text-xs font-medium",
                statusClass(rowStatus),
              )}
            >
              {statusLabel(rowStatus)}
            </span>
          </button>
        );
      })}
    </div>
  );
}

function resultHistory(runbooks: ReturnType<typeof useRunbooksService>) {
  let snapshot = { results: loadResults(), traceMap: loadResultTraces() };
  const listeners = new Set<() => void>();
  const publish = (results: StoredRunResult[], id: string, execution: RunbookExecutionRecord) => {
    snapshot = { results, traceMap: { ...snapshot.traceMap, [id]: { execution } } };
    listeners.forEach((notify) => notify());
  };
  return {
    getSnapshot: () => snapshot,
    subscribe: (notify: () => void) => {
      listeners.add(notify);
      const stop = runbooks.onExecutionEvent((event) => {
        publish(mergeExecutionEventIntoResults(snapshot.results, event), event.resultId, event.execution);
      });
      return () => { listeners.delete(notify); stop(); };
    },
    async load(result: StoredRunResult, signal: AbortSignal) {
      if (!isUuid(result.executionId)) return null;
      const cached = snapshot.traceMap[result.id]?.execution;
      if (cached?.executionId === result.executionId) return cached;
      const execution = await runbooks.getExecution(result.executionId);
      if (signal.aborted || execution === null || snapshot.traceMap[result.id]?.execution !== cached) return execution;
      const results = snapshot.results.map((item) => {
        if (item.id !== result.id) return item;
        return {
          ...item,
          status: execution.status,
          completedAt: execution.completedAt ?? item.completedAt,
          completionReason: execution.completionReason ?? item.completionReason,
        };
      });
      publish(results, result.id, execution);
      return execution;
    },
  };
}

export default function ResultsPage() {
  const { t } = useTranslation();
  const runbooks = useRunbooksService();
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();

  const activeId = searchParams.get("id");
  const runbookFilter = searchParams.get("runbook");
  const viewMode = searchParams.get("view");
  const history = useMemo(() => resultHistory(runbooks), [runbooks]);
  const { results, traceMap } = useSyncExternalStore(history.subscribe, history.getSnapshot, history.getSnapshot);
  const [client] = useState(() => new QueryClient());
  const [selectedStepKey, setSelectedStepKey] = useState<string | null>(null);
  const { canOperate, operatorTitle } = useActionPermissions();
  // Which panel shows below lg; at lg+ all three are visible side by side.
  const [activePanel, setActivePanel] = useState<ResultsPanelId>("summary");
  const [cancelPending, setCancelPending] = useState(false);
  const [cancelError, setCancelError] = useState<string | null>(null);

  const sortedResults = sortResults(results);
  let filteredResults = sortedResults;
  if (runbookFilter !== null && runbookFilter.length > 0) {
    filteredResults = sortedResults.filter((result) => result.runbookId === runbookFilter);
  }
  const resultCounts = filteredResults.reduce<Record<RunResultStatus | "total", number>>(
    (counts, result) => {
      counts.total += 1;
      counts[effectiveStatus(result, traceMap[result.id]?.execution)] += 1;
      return counts;
    },
    {
      total: 0,
      queued: 0,
      pending: 0,
      awaiting_approval: 0,
      running: 0,
      claim_expired: 0,
      completed: 0,
      failed: 0,
      cancelled: 0,
    },
  );
  const showAllHistory =
    activeId === null &&
    (viewMode === "history" || runbookFilter === null || runbookFilter.length === 0);

  const activeResult =
    sortedResults.find((result) => result.id === activeId) ?? null;
  let activeExecution: RunbookExecutionRecord | null = null;
  if (activeId !== null) {
    activeExecution = traceMap[activeId]?.execution ?? null;
  }

  useQuery({
    queryKey: ["result-execution", activeId, activeResult?.executionId],
    enabled: isUuid(activeResult?.executionId),
    queryFn: ({ signal }) => activeResult === null ? null : history.load(activeResult, signal),
    networkMode: "always",
    retry: false,
    refetchOnWindowFocus: false,
  }, client);

  const [previousActiveExecution, setPreviousActiveExecution] = useState(activeExecution);
  if (previousActiveExecution !== activeExecution) {
    setPreviousActiveExecution(activeExecution);
    if (activeExecution === null) {
      setSelectedStepKey(null);
    } else {
      const preferred =
        activeExecution.steps.find((step) => step.status === "running") ??
        activeExecution.steps.find((step) => step.status === "pending") ??
        activeExecution.steps.find((step) => step.status === "failed") ??
        activeExecution.steps.find((step) => step.status === "completed") ??
        activeExecution.steps[0];
      setSelectedStepKey((current) => {
        if (
          current !== null &&
          current.length > 0 &&
          activeExecution.steps.some((step) => stepSelectionKey(step) === current)
        ) {
          return current;
        }

        if (preferred !== undefined) {
          return stepSelectionKey(preferred);
        }

        return null;
      });
    }
  }

  const activeStep =
    activeExecution?.steps.find((step) => stepSelectionKey(step) === selectedStepKey) ??
    activeExecution?.steps[0] ??
    null;

  // Picking a step means "show me its output", which on narrow widths lives
  // on another tab.
  const handleSelectStep = (stepKey: string) => {
    setSelectedStepKey(stepKey);
    setActivePanel("output");
  };

  const activeExecutionId = activeResult?.executionId;
  const handleCancel = async () => {
    if (cancelPending) return;
    const executionId = activeExecutionId;
    if (!isUuid(executionId)) {
      setCancelError("This execution cannot be cancelled because its execution ID is unavailable.");
      return;
    }

    setCancelError(null);
    setCancelPending(true);
    // A promise chain, not try/finally, which the React Compiler can't lower.
    const cancelExecution = async () => {
      await runbooks.cancelExecution(executionId);
    };
    await cancelExecution()
      .catch((error: unknown) => {
        let message = "Unable to cancel this runbook execution.";
        if (error instanceof Error) message = error.message;
        setCancelError(message);
      })
      .finally(() => {
        setCancelPending(false);
      });
  };

  // ── Filtered list view when ?runbook=<id> is present ─────────────────────
  if (runbookFilter !== null && runbookFilter.length > 0 && activeId === null) {
    const runbookTitle = filteredResults[0]?.runbookTitle ?? "Runbook";
    let resultPluralSuffix = "s";
    if (resultCounts.total === 1) {
      resultPluralSuffix = "";
    }

    return (
      <div className="flex h-screen overflow-hidden">
        <Navbar />
        <div className="flex flex-1 flex-col overflow-hidden">
          <TopBar />
          <div className="flex flex-1 flex-col overflow-hidden">
            <div className="bs-page-header flex min-h-[3.25rem] shrink-0 items-center gap-2 border-b border-border px-4 py-2">
              <button
                onClick={() => { void navigate(`/runbooks?id=${runbookFilter}`); }}
                className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground transition-colors"
              >
                <ArrowLeft size={12} />
                {t("common.results.backToRunbook")}
              </button>
              <span aria-hidden="true" className="text-muted-foreground/30">/</span>
              <span className="flex-1 truncate text-lg font-semibold tracking-[-0.015em] text-foreground">
                {t("common.results.resultsFor")} {runbookTitle}
              </span>
              <span className="rounded-full border border-border px-2 py-0.5 text-xs text-muted-foreground">
                {resultCounts.total} run{resultPluralSuffix}
              </span>
            </div>
            <div className="flex-1 overflow-y-auto px-6 py-6">
              <ResultsList
                results={filteredResults}
                traceMap={traceMap}
                emptyMessage={t("common.results.noResultsYetRunThisRunbook")}
                onSelect={(resultId) => { void navigate(`/results?id=${resultId}`); }}
              />
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (showAllHistory) {
    return (
      <div className="flex h-screen overflow-hidden">
        <Navbar />
        <div className="flex flex-1 flex-col overflow-hidden">
          <TopBar />
          <div className="flex flex-1 flex-col overflow-hidden">
            <div className="bs-page-header flex min-h-[3.25rem] shrink-0 items-center gap-2 border-b border-border px-4 py-2">
              <span className="flex-1 truncate text-lg font-semibold tracking-[-0.015em] text-foreground">
                {t("common.results.allRunbookResults")}
              </span>
              <button
                data-tour="results-runbooks-btn"
                onClick={() => { void navigate("/runbooks"); }}
                className="flex h-8 shrink-0 items-center gap-1.5 rounded-md border border-border px-2.5 text-[13px] max-sm:h-11 hover:bg-muted transition-colors"
              >
                <BookOpen size={12} />
                {t("common.results.runbooks")}
              </button>
            </div>
            <div className="flex-1 overflow-y-auto px-6 py-6">
              {filteredResults.length > 0 && (
                <div
                  data-tour="results-stats"
                  className="mb-4 grid gap-3 md:grid-cols-4"
                >
                  <div className="rounded-lg border border-border bg-muted/20 p-3">
                    <div className="text-xs font-medium uppercase tracking-[0.06em] text-muted-foreground">
                      {t("common.results.total")}
                    </div>
                    <div className="mt-1 text-lg font-medium">
                      {resultCounts.total}
                    </div>
                  </div>
                  <div className="rounded-lg border border-border p-3">
                    <div className="text-xs font-medium uppercase tracking-[0.06em] text-muted-foreground">
                      {t("common.results.running")}
                    </div>
                    <div className="mt-1 text-lg font-medium text-foreground">
                      {resultCounts.running}
                    </div>
                  </div>
                  <div className="rounded-lg border border-border p-3">
                    <div className="text-xs font-medium uppercase tracking-[0.06em] text-muted-foreground">
                      {t("common.results.completed_4")}
                    </div>
                    <div className="mt-1 text-lg font-medium text-primary">
                      {resultCounts.completed}
                    </div>
                  </div>
                  <div className="rounded-lg border border-border bg-destructive/5 p-3">
                    <div className="text-xs font-medium uppercase tracking-[0.06em] text-muted-foreground">
                      {t("common.results.failedCancelled")}
                    </div>
                    <div className="mt-1 text-lg font-medium text-destructive">
                      {resultCounts.failed +
                        resultCounts.cancelled +
                        resultCounts.claim_expired}
                    </div>
                  </div>
                </div>
              )}

              <div data-tour="results-list">
                <ResultsList
                  results={filteredResults}
                  traceMap={traceMap}
                  emptyMessage={t("common.results.noRunbookResultsYet")}
                  onSelect={(resultId) => { void navigate(`/results?id=${resultId}`); }}
                />
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-screen overflow-hidden">
      <Navbar />
      <div className="flex flex-1 flex-col overflow-hidden">
        <TopBar />
        <div className="flex flex-1 overflow-hidden">
          {activeResult === null && (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 text-center text-muted-foreground">
              <FileText size={36} className="opacity-25" />
              <p className="text-sm">
                {t("common.results.selectAResultOrRun")}
              </p>
              <button
                onClick={() => { void navigate("/runbooks"); }}
                className="flex items-center gap-1.5 rounded-lg border border-dashed border-border px-4 py-2 text-xs hover:border-primary/40 hover:text-foreground transition-colors"
              >
                <BookOpen size={12} />
                {t("common.results.goToRunbooks")}
              </button>
            </div>
          )}
          {activeResult !== null && (
            <div className="flex flex-1 flex-col overflow-hidden">
              {/* Title first: the runbook's name (it links back to the runbook), then the run ID and status. */}
              <div className="bs-page-header flex min-h-[3.25rem] shrink-0 items-start gap-3 border-b border-border px-4 py-2.5">
                <div className="min-w-0 flex-1">
                  <button
                    data-tour="results-runbooks-btn"
                    onClick={() => {
                      void navigate(`/runbooks?id=${activeResult.runbookId}`);
                    }}
                    className="line-clamp-2 text-left text-lg font-semibold leading-6 tracking-[-0.015em] text-foreground underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                  >
                    {activeResult.runbookTitle}
                  </button>
                  <div className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                    <span className="font-mono">{activeResult.id.slice(0, 8)}</span>
                    <span
                      className={cn(
                        "rounded-full px-2 py-0.5 text-xs font-medium",
                        statusClass(effectiveStatus(activeResult, activeExecution)),
                      )}
                    >
                      {statusLabel(effectiveStatus(activeResult, activeExecution))}
                    </span>
                  </div>
                </div>
                <button
                  data-tour="results-history-btn"
                  onClick={() => { void navigate("/results?view=history"); }}
                  className="flex size-8 shrink-0 items-center justify-center rounded-md border border-border max-sm:size-11 hover:bg-muted transition-colors"
                  title={t("common.results.allRunbookResults_2")}
                >
                  <History size={14} />
                </button>
                {activeResult.status === "running" && (
                  <button
                    onClick={() => { void handleCancel(); }}
                    title={operatorTitle}
                    disabled={!canOperate || cancelPending}
                    className="flex h-8 shrink-0 items-center gap-1.5 rounded-md border border-border px-2.5 text-[13px] max-sm:h-11 hover:bg-muted transition-colors disabled:opacity-50"
                  >
                    {cancelPending && <Loader2 size={11} className="animate-spin" />}
                    {!cancelPending && <X size={11} />}
                    {t("common.actions.cancel")}
                  </button>
                )}
              </div>

              {cancelError !== null && (
                <div
                  className="flex items-center gap-2 border-b border-destructive/30 bg-destructive/10 px-4 py-2 text-xs text-destructive"
                  role="alert"
                >
                  <AlertCircle size={13} />
                  <span>{cancelError}</span>
                </div>
              )}

              <ResultsDetailPanels
                activePanel={activePanel}
                onActivePanelChange={setActivePanel}
                summary={
                  <SummaryPanel
                    result={activeResult}
                    execution={activeExecution}
                    onViewOutput={(step) => {
                      handleSelectStep(stepSelectionKey(step));
                    }}
                  />
                }
                steps={
                  <StepsPanel
                    execution={activeExecution}
                    selectedStepKey={selectedStepKey}
                    onSelect={handleSelectStep}
                  />
                }
                output={<OutputPanel step={activeStep} />}
                stepsProgress={stepsProgressOf(activeExecution)}
              />
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
