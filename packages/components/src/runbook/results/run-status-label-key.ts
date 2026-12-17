import type { RunbookExecutionSummaryRecord } from "../../services/contracts";

/** The translation key of the name of each run and step status. */
export const RUN_STATUS_LABEL_KEY: Record<
  RunbookExecutionSummaryRecord["status"] | "skipped",
  string
> = {
  awaiting_approval: "common.results.statusAwaitingApproval",
  awaiting_review: "common.results.statusAwaitingReview",
  skipped: "common.results.statusSkipped",
  queued: "common.results.statusQueued",
  pending: "common.results.statusPending",
  running: "common.results.statusRunning",
  claim_expired: "common.results.statusClaimExpired",
  completed: "common.results.statusCompleted",
  failed: "common.results.statusFailed",
  cancelled: "common.results.statusCancelled",
};
