import { useFormatters, useTranslation } from "@bitsentry-ce/i18n";
import type {
  RunbookExecutionRecord,
  RunbookExecutionStepRecord,
} from "../services/contracts";

function readStepOutputTruncation(step: RunbookExecutionStepRecord): number | null {
  const metadata = step.metadata;
  if (metadata === undefined || metadata.outputTruncated !== true) {
    return null;
  }
  const maxOutputBytes = metadata.maxOutputBytes;
  if (typeof maxOutputBytes !== "number" || !Number.isFinite(maxOutputBytes) || maxOutputBytes <= 0) {
    return null;
  }
  return maxOutputBytes;
}

export function StepOutputTruncationNotice({
  step,
  executionStatus,
}: {
  step: RunbookExecutionStepRecord | null | undefined;
  executionStatus?: RunbookExecutionRecord["status"];
}) {
  const { t } = useTranslation();
  const formatters = useFormatters();
  if (step === null || step === undefined) {
    return null;
  }
  const maxOutputChars = readStepOutputTruncation(step);
  if (maxOutputChars === null) {
    return null;
  }
  const maxChars = formatters.number(maxOutputChars);
  const stillRunning = step.status === "running" && (executionStatus === undefined || executionStatus === "running");
  let message = t("common.results.outputTruncatedCompleted", { maxChars });
  if (stillRunning) {
    message = t("common.results.outputTruncatedRunning", { maxChars });
  }
  return (
    <p className="mt-2 text-xs text-muted-foreground">
      {message}
    </p>
  );
}
