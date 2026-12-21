import type { JsonObject } from '../json.types'
import { z } from "zod";

export const runOutcomeStatusSchema = z.enum([
  "awaiting_approval",
  "awaiting_review",
  "queued",
  "pending",
  "running",
  "claim_expired",
  "completed",
  "failed",
  "cancelled",
]);
/**
 * The one-line, human-readable outcome that leads a run's Summary, e.g.
 * "Completed 3 of 3 steps in 0.6 s" or "Failed at step 2 of 3: Check disk".
 *
 * Built only from data the Results view already holds; kept free of React so
 * the wording rules are testable alone.
 */

export type RunOutcomeStatus =
  z.infer<typeof runOutcomeStatusSchema>;
export const runOutcomeToneSchema = z.enum([
  "success",
  "danger",
  "warning",
  "neutral",
]);

export type RunOutcomeTone = z.infer<typeof runOutcomeToneSchema>;

export interface RunOutcomeStep {
  status: string;
  title: string;
}

export interface RunOutcomeInput {
  status: RunOutcomeStatus;
  /** The execution's steps, or null while only the run summary is known. */
  steps: readonly RunOutcomeStep[] | null;
  completedSteps: number;
  totalSteps: number;
  startedAt: string | undefined;
  completedAt: string | undefined;
  /** Why the run ended, as the execution records it ("idle_timeout" when nothing happened for too long). */
  completionReason?: string;
  /** The run's idle timeout in minutes, when the host knows it. */
  idleTimeoutMinutes?: number;
}

export interface RunOutcome {
  text: string;
  tone: RunOutcomeTone;
}

type Translate = (key: string, options?: JsonObject) => string;

const MS_PER_SECOND = 1000;
const SECONDS_PER_MINUTE = 60;
const SECONDS_PER_HOUR = 3600;
/** Below this many seconds the duration keeps one decimal ("0.6 s"). */
const FRACTIONAL_SECONDS_LIMIT = 10;

/** Milliseconds between two ISO timestamps, or null when either is missing or invalid. */
export function runDurationMs(
  startedAt: string | undefined,
  completedAt: string | undefined,
): number | null {
  if (startedAt === undefined || completedAt === undefined) return null;
  const elapsed = Date.parse(completedAt) - Date.parse(startedAt);
  return Number.isFinite(elapsed) && elapsed >= 0 ? elapsed : null;
}

/** "0.6 s", "42 s", "3 min 5 s", "1 h 12 min". */
export function formatRunDuration(ms: number, t: Translate): string {
  const seconds = ms / MS_PER_SECOND;
  if (seconds < FRACTIONAL_SECONDS_LIMIT) {
    return t("common.results.durationSeconds", {
      value: Math.round(seconds * 10) / 10,
    });
  }
  const totalSeconds = Math.round(seconds);
  if (totalSeconds < SECONDS_PER_MINUTE) {
    return t("common.results.durationSeconds", { value: totalSeconds });
  }
  if (totalSeconds < SECONDS_PER_HOUR) {
    return t("common.results.durationMinutes", {
      minutes: Math.floor(totalSeconds / SECONDS_PER_MINUTE),
      seconds: totalSeconds % SECONDS_PER_MINUTE,
    });
  }
  return t("common.results.durationHours", {
    hours: Math.floor(totalSeconds / SECONDS_PER_HOUR),
    minutes: Math.floor((totalSeconds % SECONDS_PER_HOUR) / SECONDS_PER_MINUTE),
  });
}

function completedOutcome(input: RunOutcomeInput, t: Translate): RunOutcome {
  const counts = { completed: input.completedSteps, count: input.totalSteps };
  const duration = runDurationMs(input.startedAt, input.completedAt);
  let text = t("common.results.outcomeCompletedSteps", counts);
  if (duration !== null) {
    text = t("common.results.outcomeCompleted", {
      ...counts,
      duration: formatRunDuration(duration, t),
    });
  }
  return { text, tone: "success" };
}

function failedOutcome(input: RunOutcomeInput, t: Translate): RunOutcome {
  const steps = input.steps ?? [];
  const index = steps.findIndex((step) => step.status === "failed");
  if (index === -1) {
    return {
      text: t("common.results.outcomeFailed", {
        completed: input.completedSteps,
        count: input.totalSteps,
      }),
      tone: "danger",
    };
  }

  const position = { position: index + 1, total: steps.length };
  const title = steps[index].title.trim();
  let text = t("common.results.outcomeFailedAtUntitled", position);
  if (title.length > 0) text = t("common.results.outcomeFailedAt", { ...position, title });
  return { text, tone: "danger" };
}

const PROGRESS_OUTCOMES: Record<
  "running" | "claim_expired",
  { key: string; tone: RunOutcomeTone }
> = {
  running: { key: "common.results.outcomeRunning", tone: "neutral" },
  claim_expired: { key: "common.results.outcomeInterrupted", tone: "danger" },
};

function cancelledOutcome(input: RunOutcomeInput, t: Translate): RunOutcome {
  const minutes = input.idleTimeoutMinutes;
  if (
    input.completionReason === "idle_timeout" &&
    minutes !== undefined &&
    Number.isFinite(minutes) &&
    minutes > 0
  ) {
    return {
      text: t("common.results.outcomeCancelledIdle", { count: minutes }),
      tone: "warning",
    };
  }
  return {
    text: t("common.results.outcomeCancelled", {
      completed: input.completedSteps,
      count: input.totalSteps,
    }),
    tone: "warning",
  };
}

export function describeRunOutcome(
  input: RunOutcomeInput,
  t: Translate,
): RunOutcome {
  switch (input.status) {
    case "completed":
      return completedOutcome(input, t);
    case "failed":
      return failedOutcome(input, t);
    case "queued":
    case "pending":
      return { text: t("common.results.outcomeWaiting"), tone: "neutral" };
    case "awaiting_approval":
      return { text: t("common.results.statusAwaitingApproval"), tone: "warning" };
    case "awaiting_review":
      return { text: t("common.results.statusAwaitingReview"), tone: "warning" };
    case "cancelled":
      return cancelledOutcome(input, t);
    case "running":
    case "claim_expired": {
      const { key, tone } = PROGRESS_OUTCOMES[input.status];
      return {
        text: t(key, {
          completed: input.completedSteps,
          count: input.totalSteps,
        }),
        tone,
      };
    }
  }
}
