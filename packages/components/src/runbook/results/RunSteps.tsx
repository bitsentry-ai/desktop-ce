import { useState, type ReactNode } from "react";
import { ArrowLeft } from "lucide-react";
import { useTranslation } from "@bitsentry-ce/i18n";
import { markHiddenCharacters } from "../../lib/mark-hidden-characters";
import { cn } from "../../lib/utils";
import { translateAgentError } from "../../lib/translate-agent-error";
import type {
  RunbookExecutionRecord,
  RunbookExecutionStepRecord,
} from "../../services/contracts";
import { RESULTS_STEP_TITLE_CLASS } from "../resultsStepStyles";
import { RunOutputBlock } from "../RunOutputBlock";
import { StepOutputTruncationNotice } from "../StepOutputTruncationNotice";
import { StructuredOutputDisplay } from "../StructuredOutputDisplay";
import { RunDetailDisclosure } from "./RunDetailDisclosure";
import { RUN_STATUS_LABEL_KEY } from "./run-status-label-key";
import { StepTypeIcon } from "./StepTypeIcon";

type Translate = ReturnType<typeof useTranslation>["t"];

/** Host additions to the step list and output pane: how a step error reads, and badges a host adds under a step. */
export interface RunStepsHost {
  describeError?: (error: string) => string;
  stepBadges?: (step: RunbookExecutionStepRecord, index: number) => ReactNode;
}

function getStepTitle(
  step: Pick<RunbookExecutionStepRecord, "title">,
  position: number,
  t: Translate,
) {
  if (step.title !== "") {
    return markHiddenCharacters(step.title);
  }

  return t("common.incidentArtifactsRail.stepNumber", {
    order: position,
  });
}

function stepStatusLabelKey(
  status: RunbookExecutionStepRecord["status"],
): string {
  return RUN_STATUS_LABEL_KEY[status];
}

function stepStatusTextClass(
  status: RunbookExecutionStepRecord["status"],
): string {
  switch (status) {
    case "failed":
    case "cancelled":
      return "text-destructive";
    case "running":
    case "awaiting_approval":
      return "text-[hsl(var(--warning-text))]";
    case "completed":
    case "pending":
    case "skipped":
      return "text-muted-foreground";
  }
}

function StepError({
  error,
  host,
}: {
  error: string | undefined;
  host: RunStepsHost;
}) {
  const { t } = useTranslation();
  if (error === undefined || error === "") {
    return null;
  }

  return (
    <div className="mt-2 truncate text-xs text-destructive">
      {markHiddenCharacters(host.describeError?.(error) ?? translateAgentError(error, t))}
    </div>
  );
}

function StepButton({
  host,
  index,
  isSelected,
  onSelect,
  step,
}: {
  host: RunStepsHost;
  index: number;
  isSelected: boolean;
  onSelect: (actionId: string) => void;
  step: RunbookExecutionStepRecord;
}) {
  const { t } = useTranslation();
  const position = index + 1;
  const title = getStepTitle(step, position, t);
  const badges = host.stepBadges?.(step, index) ?? null;

  return (
    <button
      type="button"
      aria-pressed={isSelected}
      title={title}
      onClick={() => {
        onSelect(step.actionId);
      }}
      className={cn(
        "w-full px-4 py-2.5 text-left text-foreground transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40",
        isSelected ? "bg-[hsl(var(--selection))]" : "hover:bg-muted/40",
      )}
    >
      <div className="flex items-start gap-1.5">
        <span className="shrink-0 text-sm leading-5 tabular-nums text-muted-foreground">
          {position} ·
        </span>
        <StepTypeIcon step={step} />
        <span className={RESULTS_STEP_TITLE_CLASS}>{title}</span>
      </div>
      {(step.status !== "completed" || badges !== null) && (
        <div className="mt-0.5 flex items-center gap-2 text-xs">
          {step.status !== "completed" && (
            <span className={stepStatusTextClass(step.status)}>
              {t(stepStatusLabelKey(step.status))}
            </span>
          )}
          {badges}
        </div>
      )}
      <StepError error={step.error} host={host} />
    </button>
  );
}

function StepList({
  execution,
  host,
  onSelect,
  selectedActionId,
}: {
  execution: RunbookExecutionRecord | null;
  host: RunStepsHost;
  onSelect: (actionId: string) => void;
  selectedActionId: string | null;
}) {
  const { t } = useTranslation();

  if (execution === null) {
    return (
      <div className="px-4 py-3">
        <p className="text-[13px] leading-[18px] text-muted-foreground">
          {t("runbooks.results.waitingForExecutionState")}
        </p>
      </div>
    );
  }

  return (
    <div className="divide-y divide-border">
      {execution.steps.map((step, index) => (
        <StepButton
          key={`${String(step.order)}:${step.actionId}`}
          host={host}
          index={index}
          isSelected={selectedActionId === step.actionId}
          onSelect={onSelect}
          step={step}
        />
      ))}
    </div>
  );
}

function getStepOutputEmptyMessage(
  status: RunbookExecutionStepRecord["status"],
  t: Translate,
) {
  if (status === "awaiting_approval") {
    return t("common.results.statusAwaitingApproval");
  }
  if (status === "running" || status === "pending") {
    return t("runbooks.results.thisStepIsStillProducing");
  }

  return t("runbooks.results.noOutputCapturedForThis");
}

function StepOutputError({
  error,
  host,
}: {
  error: string | undefined;
  host: RunStepsHost;
}) {
  const { t } = useTranslation();
  if (error === undefined || error === "") {
    return null;
  }

  return (
    <div className="rounded-lg border border-destructive/20 bg-destructive/5 p-3 text-xs whitespace-pre-wrap text-destructive">
      {markHiddenCharacters(host.describeError?.(error) ?? translateAgentError(error, t))}
    </div>
  );
}

function StepInput({ input }: { input: RunbookExecutionStepRecord["input"] }) {
  const { t } = useTranslation();
  if (input === undefined || Object.keys(input).length === 0) {
    return null;
  }

  return <RunDetailDisclosure label={t("common.results.input")} value={JSON.stringify(input)} />;
}

function SelectedStepOutput({
  executionStatus,
  host,
  position,
  step,
}: {
  executionStatus: RunbookExecutionRecord["status"] | undefined;
  host: RunStepsHost;
  position: number;
  step: RunbookExecutionStepRecord;
}) {
  const { t } = useTranslation();

  return (
    <div className="min-w-0 space-y-3">
      <div>
        <div className="text-sm font-medium">{getStepTitle(step, position, t)}</div>
        {step.status !== "completed" && (
          <div
            className={cn("mt-0.5 text-xs", stepStatusTextClass(step.status))}
          >
            {t(stepStatusLabelKey(step.status))}
          </div>
        )}
      </div>
      <StepInput input={step.input} />
      <StepOutputError error={step.error} host={host} />
      <div>
        <RunOutputBlock
          value={step.output ?? ""}
          emptyMessage={getStepOutputEmptyMessage(step.status, t)}
        />
        <StepOutputTruncationNotice step={step} executionStatus={executionStatus} />
      </div>
      <StructuredOutputDisplay
        collapsed
        metadata={step.metadata}
        structuredOutput={step.structuredOutput}
      />
    </div>
  );
}

function OutputPanelContent({
  executionStatus,
  host,
  position,
  step,
}: {
  executionStatus: RunbookExecutionRecord["status"] | undefined;
  host: RunStepsHost;
  position: number;
  step: RunbookExecutionStepRecord | null;
}) {
  const { t } = useTranslation();

  if (step === null) {
    return (
      <p className="text-[13px] leading-[18px] text-muted-foreground">
        {t("runbooks.results.selectAStepToInspect")}
      </p>
    );
  }

  return (
    <SelectedStepOutput
      executionStatus={executionStatus}
      host={host}
      position={position}
      step={step}
    />
  );
}

/**
 * A run's steps on the left and the selected step's output on the right. Below `lg` only one shows at a time: picking a
 * step opens its output, and a link above the output goes back to the list.
 */
export function RunSteps({
  activeStep,
  execution,
  host,
  onSelect,
  selectedActionId,
}: {
  activeStep: RunbookExecutionStepRecord | null;
  execution: RunbookExecutionRecord | null;
  host: RunStepsHost;
  onSelect: (actionId: string) => void;
  selectedActionId: string | null;
}) {
  const { t } = useTranslation();
  const [stepListOpen, setStepListOpen] = useState(false);
  const showOutput = activeStep !== null && !stepListOpen;
  let activePosition = 0;
  if (activeStep !== null && execution !== null) {
    activePosition = execution.steps.indexOf(activeStep) + 1;
  }

  return (
    <div className="flex min-h-0 flex-1 overflow-hidden">
      <div
        data-tour="results-steps"
        className={cn(
          "w-full overflow-y-auto lg:w-80 lg:shrink-0 lg:border-r lg:border-border",
          showOutput && "max-lg:hidden",
        )}
      >
        <StepList
          execution={execution}
          host={host}
          onSelect={(actionId) => {
            onSelect(actionId);
            setStepListOpen(false);
          }}
          selectedActionId={selectedActionId}
        />
      </div>
      <div
        data-tour="results-output"
        className={cn(
          "min-w-0 flex-1 overflow-y-auto px-6 py-4 max-sm:px-4",
          !showOutput && "max-lg:hidden",
        )}
      >
        <button
          type="button"
          onClick={() => {
            setStepListOpen(true);
          }}
          className="mb-3 flex items-center gap-1 text-xs text-muted-foreground transition-colors hover:text-foreground max-sm:h-11 lg:hidden"
        >
          <ArrowLeft size={12} />
          {t("runbooks.results.steps")}
          {activeStep !== null && execution !== null && (
            <span className="tabular-nums">
              · {activePosition}/{execution.steps.length}
            </span>
          )}
        </button>
        <OutputPanelContent
          executionStatus={execution?.status}
          host={host}
          position={activePosition}
          step={activeStep}
        />
      </div>
    </div>
  );
}
