import type { RunbookExecutionSummaryRecord } from "../../services/contracts";

type RunStatus = RunbookExecutionSummaryRecord["status"];

type RunStepSegment = "done" | "failed" | "running" | "waiting" | "rest";

const MOST_SEGMENTS_DRAWN = 10;

const NEXT_STEP_SEGMENT: Record<RunStatus, RunStepSegment> = {
  failed: "failed",
  claim_expired: "failed",
  running: "running",
  awaiting_approval: "waiting",
  awaiting_review: "waiting",
  completed: "rest",
  cancelled: "rest",
  queued: "rest",
  pending: "rest",
};

function wholeNumber(value: number): number {
  if (!Number.isFinite(value) || value < 0) return 0;
  return Math.floor(value);
}

function finishedSegments(done: number, total: number, drawn: number): number {
  if (total <= drawn) return done;
  const scaled = Math.floor((done * drawn) / total);
  if (done > 0 && scaled === 0) return 1;
  if (done < total && scaled === drawn) return drawn - 1;
  return scaled;
}

/**
 * The segments of a run row's step meter, left to right: one per step, or ten for a longer run. Finished steps come
 * first, then the step the run stopped on (failed, running or waiting for approval), then the steps it never reached.
 * A run with no steps has no meter.
 */
export function runStepSegments(
  status: RunStatus,
  stepCount: number,
  completedStepCount: number,
): RunStepSegment[] {
  const total = wholeNumber(stepCount);
  if (total === 0) return [];
  const done = Math.min(total, wholeNumber(completedStepCount));
  const drawn = Math.min(total, MOST_SEGMENTS_DRAWN);
  const finished = finishedSegments(done, total, drawn);
  return Array.from({ length: drawn }, (_, index) => {
    if (index < finished) return "done";
    if (index === finished) return NEXT_STEP_SEGMENT[status];
    return "rest";
  });
}
