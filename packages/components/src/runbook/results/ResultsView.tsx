import { useState, type ComponentType, type ReactNode } from "react";
import {
  AlertCircle,
  BookOpen,
  FileText,
  History,
  Loader2,
  RefreshCw,
  X,
} from "lucide-react";
import { useTranslation } from "@bitsentry-ce/i18n";
import { markHiddenCharacters } from "../../lib/mark-hidden-characters";
import { cn } from "../../lib/utils";
import { PageHeader, PageHeaderBand } from "../../page/PageHeader";
import type {
  RunbookExecutionRecord,
  RunbookExecutionStepRecord,
} from "../../services/contracts";
import { describeRunOutcome } from "../runOutcome";
import { getPreferredStepActionId } from "./get-preferred-step-action-id";
import { ResultsRunList } from "./ResultsRunList";
import { RunDetailDisclosure } from "./RunDetailDisclosure";
import { FetchErrorState, LoadingState } from "./ResultsStates";
import { RunStatusLabel } from "./RunStatusLabel";
import { RunSteps, type RunStepsHost } from "./RunSteps";
import type { ResultsRunSummary } from "./results-run-summary";

/** The run list as the host loaded it. */
interface ResultsListSource {
  runs: ResultsRunSummary[];
  isLoading: boolean;
  error: Error | null;
  onRetry: () => void;
}

/**
 * The open run as the host loaded it. `summary` stands in for the run when it is not in the list, such as a run
 * opened by link that the list has not caught up with.
 */
interface ResultsExecutionSource {
  record: RunbookExecutionRecord | null;
  summary: ResultsRunSummary | null;
  isLoading: boolean;
  error: Error | null;
  onRetry: () => Promise<void>;
}

/** The Cancel button of a running run. `disabledReason` disables it and says why. */
interface ResultsCancelAction {
  pending: boolean;
  onCancel: () => void;
  disabledReason?: string;
}

/** Everything a host gives the shared Results page: its data, its page frame, where links go, and host-only parts. */
interface ResultsViewProps extends RunStepsHost {
  Shell: ComponentType<{ children: ReactNode }>;
  activeRunId: string | null;
  runbookFilter: string | null;
  showHistory: boolean;
  list: ResultsListSource;
  execution: ResultsExecutionSource;
  cancel: ResultsCancelAction;
  formatDateTime: (iso: string) => string;
  onOpenRun: (runId: string) => void;
  onOpenHistory: () => void;
  onOpenRunbook: (runbookId: string) => void;
  onOpenRunbooks: () => void;
  headerMeta?: ReactNode;
  alerts?: ReactNode;
  review?: ReactNode;
}

function hasValue(value: string | null): value is string {
  return value !== null && value !== "";
}

function sortRuns(list: ResultsRunSummary[]): ResultsRunSummary[] {
  return [...list].sort(
    (left, right) =>
      new Date(right.startedAt).getTime() - new Date(left.startedAt).getTime(),
  );
}

function filterRunsByRunbook(
  runs: ResultsRunSummary[],
  runbookFilter: string | null,
) {
  if (!hasValue(runbookFilter)) {
    return runs;
  }

  return runs.filter((run) => run.runbookId === runbookFilter);
}

function getSelectedActionId(
  current: string | null,
  steps: RunbookExecutionStepRecord[],
) {
  if (
    current !== null &&
    current !== "" &&
    steps.some((step) => step.actionId === current)
  ) {
    return current;
  }

  return getPreferredStepActionId(steps);
}

function getActiveStep(
  execution: RunbookExecutionRecord | null,
  selectedActionId: string | null,
) {
  if (execution === null) {
    return null;
  }

  return (
    execution.steps.find((step) => step.actionId === selectedActionId) ??
    execution.steps[0] ??
    null
  );
}

function MetaSeparator() {
  return (
    <span aria-hidden="true" className="text-muted-foreground/50">
      ·
    </span>
  );
}

function RunStartedTime({
  formatDateTime,
  result,
}: {
  formatDateTime: (iso: string) => string;
  result: ResultsRunSummary;
}) {
  const { t } = useTranslation();
  let completedAt: string | null = null;
  let finished: string | undefined;
  if (result.completedAt !== undefined && result.completedAt !== "") {
    completedAt = result.completedAt;
    finished = t("runbooks.results.finishedAt", {
      time: formatDateTime(completedAt),
    });
  }
  const started = (
    <time
      dateTime={result.startedAt}
      title={result.status === "completed" ? finished : undefined}
    >
      {t("runbooks.results.startedAt", {
        time: formatDateTime(result.startedAt),
      })}
    </time>
  );

  if (completedAt === null || result.status === "completed") {
    return started;
  }

  return (
    <>
      {started}
      <MetaSeparator />
      <time dateTime={completedAt}>{finished}</time>
    </>
  );
}

function RunOutcomeText({
  execution,
  result,
}: {
  execution: RunbookExecutionRecord | null;
  result: ResultsRunSummary;
}) {
  const { t } = useTranslation();
  let completedSteps = result.completedStepCount;
  let totalSteps = result.stepCount;
  if (execution !== null) {
    completedSteps = execution.steps.filter(
      (step) => step.status === "completed",
    ).length;
    totalSteps = execution.steps.length;
  }
  const outcome = describeRunOutcome(
    {
      status: result.status,
      steps: execution?.steps ?? null,
      completedSteps,
      totalSteps,
      startedAt: result.startedAt,
      completedAt: result.completedAt,
      completionReason: result.completionReason,
      idleTimeoutMinutes: result.idleTimeoutMinutes,
    },
    t,
  );

  return (
    <span
      data-tour="results-summary"
      className={cn(
        "min-w-0 break-words [overflow-wrap:anywhere]",
        outcome.tone === "danger" && "text-destructive",
      )}
    >
      {markHiddenCharacters(outcome.text)}
    </span>
  );
}

function RunParameters({ execution }: { execution: RunbookExecutionRecord | null }) {
  const { t } = useTranslation();
  const parameterValues = execution?.parameterValues;
  if (parameterValues === undefined || Object.keys(parameterValues).length === 0) {
    return null;
  }

  return (
    <RunDetailDisclosure
      label={t("common.results.executionParameters")}
      value={JSON.stringify(parameterValues)}
    />
  );
}

function CancelRunButton({
  cancel,
  status,
}: {
  cancel: ResultsCancelAction;
  status: ResultsRunSummary["status"];
}) {
  const { t } = useTranslation();

  if (
    status !== "running" &&
    status !== "awaiting_approval" &&
    status !== "awaiting_review"
  ) {
    return null;
  }

  let icon = <X size={11} />;
  if (cancel.pending) {
    icon = <Loader2 size={11} className="animate-spin" />;
  }

  return (
    <button
      onClick={cancel.onCancel}
      disabled={cancel.pending || cancel.disabledReason !== undefined}
      title={markHiddenCharacters(cancel.disabledReason)}
      className="flex h-8 shrink-0 items-center gap-1.5 rounded-md border border-border px-2.5 text-[13px] max-sm:h-11 hover:bg-muted transition-colors disabled:opacity-50"
    >
      {icon}
      {t("common.actions.cancel")}
    </button>
  );
}

function ExecutionErrorBanner({
  error,
  onRetry,
}: {
  error: Error | null;
  onRetry: () => void;
}) {
  const { t } = useTranslation();

  if (error === null) {
    return null;
  }

  return (
    <div className="flex shrink-0 items-start gap-3 border-b border-destructive/20 bg-destructive/5 px-4 py-3 text-sm text-destructive">
      <AlertCircle size={16} className="mt-0.5 shrink-0" />
      <div className="min-w-0 flex-1">
        <p className="font-medium">
          {t("runbooks.results.failedToLoadExecution")}
        </p>
        <p className="mt-1 break-words text-xs">{markHiddenCharacters(error.message)}</p>
      </div>
      <button
        onClick={onRetry}
        className="flex shrink-0 items-center gap-1.5 rounded-md border border-destructive/30 px-2 py-1 text-xs text-destructive transition-colors hover:bg-destructive/10"
      >
        <RefreshCw size={14} />
        {t("common.actions.tryAgain")}
      </button>
    </div>
  );
}

function ExecutionDetailHeader({
  activeResult,
  props,
}: {
  activeResult: ResultsRunSummary;
  props: ResultsViewProps;
}) {
  const { t } = useTranslation();

  return (
    <PageHeaderBand width="wide">
      <PageHeader
        back={{ to: "/results", label: t("navigation.navbar.results") }}
        title={markHiddenCharacters(activeResult.runbookTitle)}
        status={<RunStatusLabel status={activeResult.status} />}
        actions={
          <>
            <button
              type="button"
              data-tour="results-history-btn"
              onClick={props.onOpenHistory}
              className="flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 max-sm:hidden"
              aria-label={t("runbooks.results.allRunbookResults_2")}
              title={t("runbooks.results.allRunbookResults_2")}
            >
              <History size={14} aria-hidden="true" />
            </button>
            <CancelRunButton
              cancel={props.cancel}
              status={activeResult.status}
            />
          </>
        }
        className="gap-1.5"
      >
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span className="contents max-sm:hidden">
            <button
              type="button"
              data-tour="results-runbooks-btn"
              onClick={() => {
                props.onOpenRunbook(activeResult.runbookId);
              }}
              className="inline-flex items-center gap-1 rounded-sm text-foreground underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
            >
              <BookOpen size={12} aria-hidden="true" />
              {t("dashboard.activity.openRunbook")}
            </button>
            <MetaSeparator />
          </span>
          {activeResult.triggerContext?.sourceType === "runbook_trigger" && (
            <>
              <span>
                {t("runbooks.triggers.startedBy", {
                  name: markHiddenCharacters(activeResult.triggerContext.sourceName),
                })}
              </span>
              <MetaSeparator />
            </>
          )}
          <span className="contents max-sm:hidden">
            <span className="font-mono text-muted-foreground/70">
              {activeResult.executionId.slice(0, 8)}
            </span>
            <MetaSeparator />
          </span>
          <RunStartedTime
            formatDateTime={props.formatDateTime}
            result={activeResult}
          />
          <span className="contents max-sm:hidden">
            <MetaSeparator />
          </span>
          <RunOutcomeText
            execution={props.execution.record}
            result={activeResult}
          />
          {props.headerMeta}
        </div>
        <RunParameters execution={props.execution.record} />
      </PageHeader>
    </PageHeaderBand>
  );
}

function ExecutionDetailView({
  activeResult,
  props,
}: {
  activeResult: ResultsRunSummary;
  props: ResultsViewProps;
}) {
  const execution = props.execution.record;
  const [openedActionId, setOpenedActionId] = useState<string | null>(null);
  const [pickedActionId, setPickedActionId] = useState<string | null>(null);
  let activeSelectedActionId: string | null = null;
  if (execution !== null) {
    // The view stays on the step it opened with, but a failed run shows what failed unless the user picked a step.
    const automaticActionId = execution.status === "failed" ? null : openedActionId;
    activeSelectedActionId = getSelectedActionId(
      pickedActionId ?? automaticActionId,
      execution.steps,
    );
  }
  if (openedActionId === null && activeSelectedActionId !== null)
    setOpenedActionId(activeSelectedActionId);

  return (
    <div className="flex flex-1 flex-col overflow-hidden">
      <ExecutionDetailHeader activeResult={activeResult} props={props} />
      {props.alerts}
      <ExecutionErrorBanner
        error={props.execution.error}
        onRetry={() => void props.execution.onRetry()}
      />
      {props.review}
      <RunSteps
        activeStep={getActiveStep(execution, activeSelectedActionId)}
        execution={execution}
        host={props}
        onSelect={setPickedActionId}
        selectedActionId={activeSelectedActionId}
      />
    </div>
  );
}

function ExecutionStateFrame({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const resultsTitle = t("navigation.navbar.results");

  return (
    <div className="flex flex-1 flex-col overflow-hidden">
      <PageHeaderBand width="wide">
        <PageHeader
          back={{ to: "/results", label: resultsTitle }}
          title={resultsTitle}
        />
      </PageHeaderBand>
      {children}
    </div>
  );
}

function MissingExecutionView({ onOpenRunbooks }: { onOpenRunbooks: () => void }) {
  const { t } = useTranslation();

  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-3 text-center text-muted-foreground">
      <FileText size={36} className="opacity-25" />
      <p className="text-sm">{t("runbooks.results.selectAResultOrRun")}</p>
      <button
        onClick={onOpenRunbooks}
        className="flex items-center gap-1.5 rounded-lg border border-dashed border-border px-4 py-2 text-xs hover:border-primary/40 hover:text-foreground transition-colors"
      >
        <BookOpen size={12} />
        {t("runbooks.results.goToRunbooks")}
      </button>
    </div>
  );
}

function ExecutionView({
  activeResult,
  props,
}: {
  activeResult: ResultsRunSummary | null;
  props: ResultsViewProps;
}) {
  const { t } = useTranslation();
  const { error, isLoading, onRetry } = props.execution;

  if (activeResult !== null) {
    return (
      <ExecutionDetailView
        key={activeResult.runId}
        activeResult={activeResult}
        props={props}
      />
    );
  }

  if (isLoading) {
    return (
      <ExecutionStateFrame>
        <div className="flex flex-1 items-center justify-center">
          <LoadingState message={t("runbooks.results.loadingExecution")} />
        </div>
      </ExecutionStateFrame>
    );
  }

  if (error !== null) {
    return (
      <ExecutionStateFrame>
        <div className="flex flex-1 items-center justify-center">
          <FetchErrorState
            title={t("runbooks.results.failedToLoadExecution")}
            error={error}
            onRetry={() => void onRetry()}
          />
        </div>
      </ExecutionStateFrame>
    );
  }

  return (
    <ExecutionStateFrame>
      <MissingExecutionView onOpenRunbooks={props.onOpenRunbooks} />
    </ExecutionStateFrame>
  );
}

function findActiveRun(
  runs: ResultsRunSummary[],
  activeRunId: string | null,
  fallback: ResultsRunSummary | null,
) {
  if (!hasValue(activeRunId)) {
    return null;
  }

  return runs.find((run) => run.runId === activeRunId) ?? fallback;
}

/**
 * The Results page Desktop and the Dashboard share: the run list, or one run with its header, steps and output.
 * Hosts pass their data, page frame and host-only parts; the page does not know how runs are fetched or stored.
 */
export function ResultsView(props: ResultsViewProps) {
  const { t } = useTranslation();
  const { Shell, activeRunId, list, runbookFilter } = props;
  const runs = filterRunsByRunbook(sortRuns(list.runs), runbookFilter);
  const listProps = {
    error: list.error,
    formatDateTime: props.formatDateTime,
    isLoading: list.isLoading,
    onOpenRun: props.onOpenRun,
    onRetry: list.onRetry,
    runs,
  };

  if (hasValue(runbookFilter) && !hasValue(activeRunId)) {
    const runbookTitle = markHiddenCharacters(runs[0]?.runbookTitle ?? "Runbook");
    return (
      <Shell>
        <ResultsRunList
          {...listProps}
          back={{
            to: `/runbooks?id=${runbookFilter}`,
            label: t("runbooks.results.backToRunbook"),
          }}
          emptyMessage={t("common.results.noResultsYetRunThisRunbook")}
          title={`${t("runbooks.results.resultsFor")} ${runbookTitle}`}
        />
      </Shell>
    );
  }

  if (!hasValue(activeRunId) && (props.showHistory || !hasValue(runbookFilter))) {
    return (
      <Shell>
        <ResultsRunList
          {...listProps}
          emptyMessage={t("common.results.noRunbookResultsYet")}
          title={t("navigation.navbar.results")}
        />
      </Shell>
    );
  }

  return (
    <Shell>
      <div className="flex flex-1 flex-col overflow-hidden">
        <div className="flex flex-1 overflow-hidden">
          <ExecutionView
            activeResult={findActiveRun(runs, activeRunId, props.execution.summary)}
            props={props}
          />
        </div>
      </div>
    </Shell>
  );
}
