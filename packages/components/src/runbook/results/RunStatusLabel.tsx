import { useTranslation } from "@bitsentry-ce/i18n";
import { cn } from "../../lib/utils";
import type { RunbookExecutionSummaryRecord } from "../../services/contracts";
import { RUN_STATUS_LABEL_KEY } from "./run-status-label-key";

type RunResultStatus = RunbookExecutionSummaryRecord["status"];

function statusClass(status: RunResultStatus): string {
  switch (status) {
    case "queued":
    case "pending":
      return "bg-[hsl(var(--info)/0.1)] text-[hsl(var(--info-text))]";
    case "awaiting_approval":
    case "awaiting_review":
      return "bg-[hsl(var(--warning)/0.12)] text-[hsl(var(--warning-text))]";
    case "running":
      return "bg-primary/10 text-primary";
    case "claim_expired":
      return "bg-[hsl(var(--destructive)/0.1)] text-[hsl(var(--destructive-text))]";
    case "completed":
      return "bg-[hsl(var(--success)/0.1)] text-[hsl(var(--success-text))]";
    case "failed":
      return "bg-destructive/15 text-destructive";
    case "cancelled":
      return "bg-muted text-muted-foreground";
  }
}

/** The status pill of a run that did not complete; a completed run shows none, so the pill always means something. */
export function RunStatusLabel({ status }: { status: RunResultStatus }) {
  const { t } = useTranslation();

  if (status === "completed") {
    return null;
  }

  return (
    <span
      className={cn(
        "shrink-0 rounded-full px-2 py-0.5 text-xs font-medium",
        statusClass(status),
      )}
    >
      {t(RUN_STATUS_LABEL_KEY[status])}
    </span>
  );
}
