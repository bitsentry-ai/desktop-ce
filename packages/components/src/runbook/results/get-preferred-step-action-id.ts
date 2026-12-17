import type { RunbookExecutionStepRecord } from "../../services/contracts";

type StepSelectionFields = Pick<
  RunbookExecutionStepRecord,
  "actionId" | "status" | "output"
>;

function lastStep<T>(steps: T[], matches: (step: T) => boolean): T | undefined {
  return [...steps].reverse().find(matches);
}

/** Picks the step a run opens on: one that needs attention first, otherwise the last finished step that produced output. */
export function getPreferredStepActionId(
  steps: StepSelectionFields[],
): string | null {
  const preferred =
    steps.find((step) => step.status === "awaiting_approval") ??
    steps.find((step) => step.status === "running") ??
    steps.find((step) => step.status === "failed") ??
    steps.find((step) => step.status === "pending") ??
    lastStep(
      steps,
      (step) =>
        step.status === "completed" &&
        step.output !== undefined &&
        step.output !== "",
    ) ??
    lastStep(steps, (step) => step.status === "completed") ??
    steps[0];

  return preferred?.actionId ?? null;
}
