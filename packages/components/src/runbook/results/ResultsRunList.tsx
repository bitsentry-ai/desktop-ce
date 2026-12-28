import { useState } from "react";
import { FileText } from "lucide-react";
import { useTranslation } from "@bitsentry-ce/i18n";
import { markHiddenCharacters } from "../../lib/mark-hidden-characters";
import { ListGroup, SearchField } from "../../page/ListParts";
import { groupByRecency, RECENCY_LABEL_KEY } from "../../page/group-by-recency";
import { matchesSearch } from "../../page/matches-search";
import { EMPTY_PANEL_CLASS, LIST_ROW_CLASS } from "../../page/page-classes";
import { PageBody, PageHeader } from "../../page/PageHeader";
import { shortRelativeTime } from "../../page/short-relative-time";
import { EmptyState } from "../../ui/empty-state";
import { formatRunDuration, runDurationMs } from "../runOutcome";
import { RunStatusGlyph } from "./RunStatusGlyph";
import { RunStatusLabel } from "./RunStatusLabel";
import { RUN_STATUS_LABEL_KEY } from "./run-status-label-key";
import { FetchErrorState, LoadingState } from "./ResultsStates";
import type { ResultsRunSummary } from "./results-run-summary";

const PILL_STATUSES = new Set<ResultsRunSummary["status"]>([
  "failed",
  "running",
  "awaiting_approval",
  "awaiting_review",
]);

function ResultStatus({ status }: Pick<ResultsRunSummary, "status">) {
  const { t } = useTranslation();
  if (PILL_STATUSES.has(status)) return <RunStatusLabel status={status} />;
  return <span className="sr-only">{t(RUN_STATUS_LABEL_KEY[status])}</span>;
}

function ResultStartedAt({
  formatDateTime,
  result,
}: {
  formatDateTime: (iso: string) => string;
  result: ResultsRunSummary;
}) {
  const { t } = useTranslation();
  return (
    <time
      dateTime={result.startedAt}
      title={formatDateTime(result.startedAt)}
      className="min-w-14 shrink-0 text-right text-xs tabular-nums text-muted-foreground"
    >
      {shortRelativeTime(result.startedAt, t)}
    </time>
  );
}

function ResultRow({
  formatDateTime,
  onSelect,
  result,
}: {
  formatDateTime: (iso: string) => string;
  onSelect: (runId: string) => void;
  result: ResultsRunSummary;
}) {
  const { t } = useTranslation();
  const duration = runDurationMs(result.startedAt, result.completedAt);
  return (
    <div className={LIST_ROW_CLASS}>
      <button
        type="button"
        data-tour="results-row"
        onClick={() => {
          onSelect(result.runId);
        }}
        className="flex min-w-0 flex-1 items-center gap-3 rounded-sm text-left focus-visible:outline-none"
      >
        <RunStatusGlyph status={result.status} />
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-medium text-foreground">
            {markHiddenCharacters(result.runbookTitle)}
          </div>
          {duration !== null && (
            <div className="mt-0.5 truncate text-[13px] text-muted-foreground">
              {formatRunDuration(duration, t)}
            </div>
          )}
        </div>
        <ResultStatus status={result.status} />
        <ResultStartedAt formatDateTime={formatDateTime} result={result} />
      </button>
    </div>
  );
}

function ResultsList({
  emptyMessage,
  formatDateTime,
  onSelect,
  results,
  searching,
}: {
  emptyMessage: string;
  formatDateTime: (iso: string) => string;
  onSelect: (runId: string) => void;
  results: ResultsRunSummary[];
  searching: boolean;
}) {
  const { t } = useTranslation();

  if (results.length === 0 && searching) {
    return (
      <p className="py-16 text-center text-sm text-muted-foreground">
        {t("dashboard.page.noSearchMatches")}
      </p>
    );
  }

  if (results.length === 0) {
    return (
      <EmptyState
        className={EMPTY_PANEL_CLASS}
        icon={FileText}
        title={emptyMessage}
      />
    );
  }

  const rowFor = (result: ResultsRunSummary) => (
    <ResultRow
      key={result.runId}
      formatDateTime={formatDateTime}
      onSelect={onSelect}
      result={result}
    />
  );
  const groups = groupByRecency(results, (result) => result.startedAt);
  if (groups.length === 1) {
    return <div className="flex flex-col gap-0.5">{results.map(rowFor)}</div>;
  }

  return (
    <div className="flex flex-col gap-5">
      {groups.map(({ group, items }) => (
        <ListGroup key={group} label={t(RECENCY_LABEL_KEY[group])}>
          {items.map(rowFor)}
        </ListGroup>
      ))}
    </div>
  );
}

function ResultsListState({
  emptyMessage,
  error,
  formatDateTime,
  isLoading,
  onRetry,
  onSelect,
  results,
  searching,
}: {
  emptyMessage: string;
  error: Error | null;
  formatDateTime: (iso: string) => string;
  isLoading: boolean;
  onRetry: () => void;
  onSelect: (runId: string) => void;
  results: ResultsRunSummary[];
  searching: boolean;
}) {
  const { t } = useTranslation();

  if (isLoading) {
    return <LoadingState message={t("runbooks.results.loadingResults")} />;
  }

  if (error !== null) {
    return (
      <FetchErrorState
        title={t("runbooks.results.failedToLoadResults")}
        error={error}
        onRetry={onRetry}
      />
    );
  }

  return (
    <ResultsList
      emptyMessage={emptyMessage}
      formatDateTime={formatDateTime}
      onSelect={onSelect}
      results={results}
      searching={searching}
    />
  );
}

/** The searchable list of runs, newest first and grouped by how recent they are, under the page title. */
export function ResultsRunList({
  back,
  emptyMessage,
  error,
  formatDateTime,
  isLoading,
  onOpenRun,
  onRetry,
  runs,
  title,
}: {
  back?: { to: string; label: string };
  emptyMessage: string;
  error: Error | null;
  formatDateTime: (iso: string) => string;
  isLoading: boolean;
  onOpenRun: (runId: string) => void;
  onRetry: () => void;
  runs: ResultsRunSummary[];
  title: string;
}) {
  const { t } = useTranslation();
  const [search, setSearch] = useState("");
  const matchingRuns = runs.filter((run) =>
    matchesSearch(search, [run.runbookTitle, run.executionId]),
  );
  const showSearch = !isLoading && error === null && runs.length > 0;

  return (
    <PageBody>
      <PageHeader title={title} back={back} className="pb-4">
        {showSearch && (
          <SearchField
            value={search}
            onChange={setSearch}
            label={t("dashboard.page.searchResults")}
          />
        )}
      </PageHeader>
      <ResultsListState
        emptyMessage={emptyMessage}
        error={error}
        formatDateTime={formatDateTime}
        isLoading={isLoading}
        onRetry={onRetry}
        onSelect={onOpenRun}
        results={matchingRuns}
        searching={search.trim() !== ""}
      />
    </PageBody>
  );
}
