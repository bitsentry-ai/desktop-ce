import type { RunbookExecutionRecord } from "../services/contracts";
import type { getRunbookResultHistory } from "./executionEvents";
import type { ResultsRunSummary } from "./results/results-run-summary";

type StoredRunResult = ReturnType<typeof getRunbookResultHistory>["results"][number];

const summariesOfStoredRuns = new WeakMap<StoredRunResult, ResultsRunSummary>();

/**
 * Turns a Desktop result history entry into the run the shared Results page lists. The stored entry only mirrors what
 * this window saw, so the run's execution snapshot, when there is one, decides its status, finish time and step counts.
 * The run is opened by its stored result id. A run without a snapshot here gets the same object each time, so that a live
 * update of one run does not draw the rows of all others again.
 */
export function toResultsRunSummary(
  result: StoredRunResult,
  execution: RunbookExecutionRecord | null,
): ResultsRunSummary {
  const known = summariesOfStoredRuns.get(result);
  if (execution === null && known !== undefined) return known;
  const summary: ResultsRunSummary = {
    runId: result.id,
    executionId: result.executionId ?? result.id,
    runbookId: result.runbookId,
    runbookTitle: result.runbookTitle,
    status: execution?.status ?? result.status,
    startedAt: result.startedAt,
    completedAt: result.completedAt,
    completionReason: result.completionReason,
    incidentThreadId: result.incidentThreadId,
    idleTimeoutMinutes: result.idleTimeoutMinutes,
    triggerContext: result.triggerContext,
    stepCount: result.stepCount ?? 0,
    completedStepCount: result.completedStepCount ?? 0,
  };
  if (execution === null) {
    summariesOfStoredRuns.set(result, summary);
    return summary;
  }

  return {
    ...summary,
    completedAt: execution.completedAt,
    completionReason: execution.completionReason,
    idleTimeoutMinutes: execution.idleTimeoutMinutes,
    triggerContext: execution.triggerContext,
    stepCount: execution.steps.length,
    completedStepCount: execution.steps.filter(
      (step) => step.status === "completed",
    ).length,
  };
}
