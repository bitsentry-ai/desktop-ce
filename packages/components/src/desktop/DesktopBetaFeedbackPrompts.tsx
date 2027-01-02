import type { JsonInputObject } from '../json.types'
import { useCallback, useState, useSyncExternalStore } from "react";
import { Button } from "@bitsentry-ce/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@bitsentry-ce/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@bitsentry-ce/components/ui/select";
import { Label } from "@bitsentry-ce/components/ui/label";
import { Textarea } from "@bitsentry-ce/components/ui/textarea";
import { useTranslation } from "@bitsentry-ce/i18n";
import { isTourActive } from "../tutorial/useTour";

const FEEDBACK_STATE_KEY = "bitsentry.analytics.betaFeedbackState";

type CaptureDesktopAnalyticsEvent = (event: string, properties?: JsonInputObject) => void;
type PromptKind = "first_investigation" | "product_market_fit";

type FeedbackState = {
  terminalRunCount: number;
  seenExecutionIds: string[];
  firstInvestigationPromptResolved: boolean;
  productMarketFitPromptResolved: boolean;
};

type RunbookTerminalAnalyticsDetail = {
  execution_id?: string;
  runbook_id?: string;
  status?: string;
  runbook_action_count?: number;
  has_shell_step?: boolean;
  has_ai_step?: boolean;
  has_http_step?: boolean;
  has_connector_step?: boolean;
  has_external_source_step?: boolean;
  run_duration_ms?: number;
};

type FeedbackPromptProperties = Omit<RunbookTerminalAnalyticsDetail, "status"> & {
  feedback_prompt: PromptKind;
};

type FeedbackSubmissionProperties = FeedbackPromptProperties & {
  diagnosis_use_case?: string;
  outcome?: string;
  disappointment?: string;
  missing_feedback?: string;
  missing_feedback_length?: number;
};

const DEFAULT_FEEDBACK_STATE: FeedbackState = {
  terminalRunCount: 0,
  seenExecutionIds: [],
  firstInvestigationPromptResolved: false,
  productMarketFitPromptResolved: false,
};

const DIAGNOSIS_OPTIONS = [
  { value: "production_incident", labelKey: "common.desktopBetaFeedbackPrompts.diagnosisProductionIncident" },
  { value: "local_dev_issue", labelKey: "common.desktopBetaFeedbackPrompts.diagnosisLocalDevIssue" },
  { value: "server_health_check", labelKey: "common.desktopBetaFeedbackPrompts.diagnosisServerHealthCheck" },
  { value: "log_investigation", labelKey: "common.desktopBetaFeedbackPrompts.diagnosisLogInvestigation" },
  { value: "deployment_issue", labelKey: "common.desktopBetaFeedbackPrompts.diagnosisDeploymentIssue" },
  { value: "database_issue", labelKey: "common.desktopBetaFeedbackPrompts.diagnosisDatabaseIssue" },
  { value: "queue_job_issue", labelKey: "common.desktopBetaFeedbackPrompts.diagnosisQueueJobIssue" },
  { value: "just_testing", labelKey: "common.desktopBetaFeedbackPrompts.diagnosisJustTesting" },
] as const;

const OUTCOME_OPTIONS = [
  { value: "found_issue", labelKey: "common.desktopBetaFeedbackPrompts.outcomeFoundIssue" },
  { value: "somewhat", labelKey: "common.desktopBetaFeedbackPrompts.outcomeSomewhat" },
  { value: "no", labelKey: "common.desktopBetaFeedbackPrompts.outcomeNo" },
  { value: "just_testing", labelKey: "common.desktopBetaFeedbackPrompts.outcomeJustTesting" },
] as const;

const DISAPPOINTMENT_OPTIONS = [
  { value: "very_disappointed", labelKey: "common.desktopBetaFeedbackPrompts.disappointmentVery" },
  { value: "somewhat_disappointed", labelKey: "common.desktopBetaFeedbackPrompts.disappointmentSomewhat" },
  { value: "not_disappointed", labelKey: "common.desktopBetaFeedbackPrompts.disappointmentNot" },
  { value: "dont_know_yet", labelKey: "common.desktopBetaFeedbackPrompts.disappointmentDontKnowYet" },
] as const;

const nonEmptyStr = (value: unknown): string | undefined =>
  (typeof value === "string" && value.length > 0 ? value : undefined);
const finiteNum = (value: unknown): number | undefined =>
  (typeof value === "number" && Number.isFinite(value) ? value : undefined);
const boolVal = (value: unknown): boolean | undefined => (typeof value === "boolean" ? value : undefined);

function asRecord(value: unknown): JsonInputObject | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  return Object.fromEntries(Object.entries(value));
}

function readFeedbackState(): FeedbackState {
  try {
    const raw = window.localStorage.getItem(FEEDBACK_STATE_KEY);
    const record = raw === null || raw.length === 0 ? undefined : asRecord(JSON.parse(raw));
    if (record === undefined) return DEFAULT_FEEDBACK_STATE;
    const rawIds = Array.isArray(record.seenExecutionIds) ? record.seenExecutionIds : [];
    return {
      terminalRunCount: finiteNum(record.terminalRunCount) ?? 0,
      seenExecutionIds: rawIds.filter((item): item is string => typeof item === "string"),
      firstInvestigationPromptResolved: boolVal(record.firstInvestigationPromptResolved) ?? false,
      productMarketFitPromptResolved: boolVal(record.productMarketFitPromptResolved) ?? false,
    };
  } catch {
    return DEFAULT_FEEDBACK_STATE;
  }
}

function writeFeedbackState(state: FeedbackState): boolean {
  try {
    window.localStorage.setItem(FEEDBACK_STATE_KEY, JSON.stringify(state));
    return true;
  } catch {
    return false;
  }
}

function markPromptResolved(kind: PromptKind): void {
  const state = readFeedbackState();
  writeFeedbackState({
    ...state,
    firstInvestigationPromptResolved: state.firstInvestigationPromptResolved || kind === "first_investigation",
    productMarketFitPromptResolved: state.productMarketFitPromptResolved || kind === "product_market_fit",
  });
}

function updateStateForExecution(detail: RunbookTerminalAnalyticsDetail): FeedbackState {
  const state = readFeedbackState();
  const executionId = detail.execution_id;
  if (executionId !== undefined && state.seenExecutionIds.includes(executionId)) return state;
  const nextState: FeedbackState = {
    ...state,
    terminalRunCount: state.terminalRunCount + 1,
    seenExecutionIds:
      executionId === undefined ? state.seenExecutionIds : [executionId, ...state.seenExecutionIds].slice(0, 50),
  };
  writeFeedbackState(nextState);
  return nextState;
}

function sharedPromptProperties(
  kind: PromptKind,
  detail: RunbookTerminalAnalyticsDetail | null,
): FeedbackPromptProperties {
  if (detail === null) return { feedback_prompt: kind };
  return {
    feedback_prompt: kind,
    execution_id: detail.execution_id,
    runbook_id: detail.runbook_id,
    runbook_action_count: detail.runbook_action_count,
    has_shell_step: detail.has_shell_step,
    has_ai_step: detail.has_ai_step,
    has_http_step: detail.has_http_step,
    has_connector_step: detail.has_connector_step,
    has_external_source_step: detail.has_external_source_step,
    run_duration_ms: detail.run_duration_ms,
  };
}

function readTerminalAnalyticsDetail(input: unknown): RunbookTerminalAnalyticsDetail | null {
  const detail = asRecord(input);
  if (detail === undefined) return null;
  return {
    execution_id: nonEmptyStr(detail.execution_id),
    runbook_id: nonEmptyStr(detail.runbook_id),
    status: nonEmptyStr(detail.status),
    runbook_action_count: finiteNum(detail.runbook_action_count),
    has_shell_step: boolVal(detail.has_shell_step),
    has_ai_step: boolVal(detail.has_ai_step),
    has_http_step: boolVal(detail.has_http_step),
    has_connector_step: boolVal(detail.has_connector_step),
    has_external_source_step: boolVal(detail.has_external_source_step),
    run_duration_ms: finiteNum(detail.run_duration_ms),
  };
}

type Prompt = { kind: PromptKind; detail: RunbookTerminalAnalyticsDetail };
let prompt: Prompt | null = null;
const listeners = new Map<() => void, CaptureDesktopAnalyticsEvent>();

function subscribe(listener: () => void, capture: CaptureDesktopAnalyticsEvent) {
  listeners.set(listener, capture);
  return () => { listeners.delete(listener); };
}

function readPrompt() { return prompt; }

function publishPrompt(next: Prompt | null) {
  prompt = next;
  listeners.forEach((_, notify) => { notify(); });
}

export function publishRunbookTerminalAnalytics(summary: JsonInputObject): void {
  const detail = readTerminalAnalyticsDetail(summary);
  if (detail === null || detail.status !== "completed") return;
  const state = updateStateForExecution(detail);
  if (prompt !== null || isTourActive()) return;
  let kind: PromptKind;
  if (!state.firstInvestigationPromptResolved) kind = "first_investigation";
  else if (state.terminalRunCount >= 3 && !state.productMarketFitPromptResolved) kind = "product_market_fit";
  else return;
  publishPrompt({ kind, detail });
  const capture = listeners.values().next().value;
  if (capture !== undefined) capture("feedback_prompt_shown", { ...sharedPromptProperties(kind, detail) });
}

export interface DesktopBetaFeedbackPromptsProps {
  captureDesktopAnalyticsEvent?: CaptureDesktopAnalyticsEvent;
}

const ignoreAnalytics: CaptureDesktopAnalyticsEvent = () => {};

function FeedbackSelectField({
  labelKey,
  value,
  onChange,
  options,
}: {
  labelKey: string;
  value: string;
  onChange: (value: string) => void;
  options: ReadonlyArray<{ value: string; labelKey: string }>;
}) {
  const { t } = useTranslation();
  return (
    <div className="space-y-2">
      <Label>{t(labelKey)}</Label>
      <Select value={value} onValueChange={onChange}>
        <SelectTrigger>
          <SelectValue placeholder={t("common.desktopBetaFeedbackPrompts.pickOne")} />
        </SelectTrigger>
        <SelectContent>
          {options.map((option) => (
            <SelectItem key={option.value} value={option.value}>{t(option.labelKey)}</SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

export function DesktopBetaFeedbackPrompts({
  captureDesktopAnalyticsEvent = ignoreAnalytics,
}: DesktopBetaFeedbackPromptsProps) {
  const { t } = useTranslation();
  const subscribeWithCapture = useCallback((notify: () => void) => subscribe(notify, captureDesktopAnalyticsEvent), [captureDesktopAnalyticsEvent]);
  const current = useSyncExternalStore(subscribeWithCapture, readPrompt, readPrompt);
  const promptKind = current?.kind ?? null;
  const promptDetail = current?.detail ?? null;
  const [diagnosisUseCase, setDiagnosisUseCase] = useState("");
  const [outcome, setOutcome] = useState("");
  const [disappointment, setDisappointment] = useState("");
  const [missingFeedback, setMissingFeedback] = useState("");

  const closePrompt = (submitted: boolean) => {
    if (promptKind === null) return;
    if (!submitted) {
      captureDesktopAnalyticsEvent("feedback_dismissed", { ...sharedPromptProperties(promptKind, promptDetail) });
    }
    markPromptResolved(promptKind);
    publishPrompt(null);
    setDiagnosisUseCase("");
    setOutcome("");
    setDisappointment("");
    setMissingFeedback("");
  };

  const submitPrompt = () => {
    if (promptKind === null) return;
    const trimmedFeedback = missingFeedback.trim();
    const properties: FeedbackSubmissionProperties = {
      ...sharedPromptProperties(promptKind, promptDetail),
      diagnosis_use_case: diagnosisUseCase.length > 0 ? diagnosisUseCase : undefined,
      outcome: outcome.length > 0 ? outcome : undefined,
      disappointment: disappointment.length > 0 ? disappointment : undefined,
    };
    if (promptKind === "first_investigation") {
      properties.missing_feedback_length = trimmedFeedback.length;
      if (trimmedFeedback.length > 0) properties.missing_feedback = trimmedFeedback.slice(0, 500);
    }
    captureDesktopAnalyticsEvent("feedback_submitted", { ...properties });
    closePrompt(true);
  };

  const isFirst = promptKind === "first_investigation";
  const canSubmit = isFirst ? diagnosisUseCase.length > 0 && outcome.length > 0 : disappointment.length > 0;

  const firstBody = (
    <div className="space-y-4">
      <FeedbackSelectField
        labelKey="common.desktopBetaFeedbackPrompts.whatWereYouDiagnosing"
        value={diagnosisUseCase}
        onChange={setDiagnosisUseCase}
        options={DIAGNOSIS_OPTIONS}
      />
      <FeedbackSelectField
        labelKey="common.desktopBetaFeedbackPrompts.didThisHelp"
        value={outcome}
        onChange={setOutcome}
        options={OUTCOME_OPTIONS}
      />
      <div className="space-y-2">
        <Label htmlFor="desktop-beta-feedback-missing">{t("common.desktopBetaFeedbackPrompts.whatWasMissing")}</Label>
        <Textarea
          id="desktop-beta-feedback-missing"
          value={missingFeedback}
          onChange={(event) => { setMissingFeedback(event.target.value); }}
          maxLength={500}
          placeholder={t("common.desktopBetaFeedbackPrompts.optionalHighLevel")}
        />
      </div>
    </div>
  );
  const pmfBody = (
    <FeedbackSelectField
      labelKey="common.desktopBetaFeedbackPrompts.disappointedIfGone"
      value={disappointment}
      onChange={setDisappointment}
      options={DISAPPOINTMENT_OPTIONS}
    />
  );

  return (
    <Dialog open={promptKind !== null} onOpenChange={(open) => { if (!open) closePrompt(false); }}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            {t(
              isFirst ? "common.desktopBetaFeedbackPrompts.quickCheck" : "common.desktopBetaFeedbackPrompts.oneMoreSignal",
            )}
          </DialogTitle>
          <DialogDescription>
            {t(
              isFirst ? "common.desktopBetaFeedbackPrompts.realDebuggingOrTrialRun" : "common.desktopBetaFeedbackPrompts.repeatableValue",
            )}
          </DialogDescription>
        </DialogHeader>
        {isFirst ? firstBody : pmfBody}
        <DialogFooter>
          <Button variant="ghost" onClick={() => { closePrompt(false); }}>
            {t("common.desktopBetaFeedbackPrompts.skip")}
          </Button>
          <Button onClick={submitPrompt} disabled={!canSubmit}>{t("common.desktopBetaFeedbackPrompts.submit")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
