import type { RunbookExecutionSummaryRecord } from "../../services/contracts";
import { useTranslation } from "@bitsentry-ce/i18n";
import { cn } from "../../lib/utils";
import { runStepSegments } from "./run-step-segments";

type RunStepSegment = ReturnType<typeof runStepSegments>[number];

const SEGMENT_CLASS: Record<RunStepSegment, string> = {
  done: "bg-success",
  failed: "bg-destructive",
  running: "animate-pulse bg-primary",
  waiting: "bg-foreground/60",
  rest: "bg-border",
};

/** How far a run got, on its row: a thin bar with a segment per step and "3/8" beside it. Left out on a phone. */
export function RunStepMeter({
  result,
}: {
  result: RunbookExecutionSummaryRecord;
}) {
  const { t } = useTranslation();
  const segments = runStepSegments(
    result.status,
    result.stepCount,
    result.completedStepCount,
  );
  if (segments.length === 0) return null;
  const label = t("common.incidentArtifactsRail.stepsComplete", {
    completed: result.completedStepCount,
    total: result.stepCount,
  });

  return (
    <span
      role="img"
      aria-label={label}
      title={label}
      className="hidden w-[116px] shrink-0 items-center gap-2 sm:flex"
    >
      <span aria-hidden="true" className="flex h-1 flex-1 gap-0.5">
        {segments.map((segment, index) => (
          <span
            key={`${String(index)}-${segment}`}
            className={cn("flex-1 rounded-full", SEGMENT_CLASS[segment])}
          />
        ))}
      </span>
      <span
        aria-hidden="true"
        className="w-9 text-right text-xs tabular-nums text-muted-foreground"
      >
        {`${String(result.completedStepCount)}/${String(result.stepCount)}`}
      </span>
    </span>
  );
}
