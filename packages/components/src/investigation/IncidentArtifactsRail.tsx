import type { JsonInputObject, JsonObject, JsonValue } from '../json.types'
import { jsonValueSchema } from '@bitsentry-ce/core/shared/json'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  AlertCircle,
  ArrowRight,
  BookOpen,
  Bot,
  ChevronRight,
  Database,
  FileText,
  Globe,
  Loader2,
  Puzzle,
  ScanSearch,
  Terminal,
  X,
} from "lucide-react";

import { MarkdownContent } from "../markdown";
import { cn } from "../lib/utils";
import { formatJsonBlockForDisplay } from "../lib/jsonDisplay";
import { StructuredOutputDisplay } from "../runbook/StructuredOutputDisplay";
import { StructuredValue } from "../runbook/StructuredValue";
import { detectRunOutputFormat, parseJsonContainer, type JsonContainer } from "../runbook/runOutputFormat";
import { readableKey } from "../runbook/recordTable";
import type {
  RunbookParameterValues,
  RunbookActionType,
  RunbookAuthoringProposalKind,
  RunbookExecutionRecord,
  RunbookExecutionStatus,
  RunbookExecutionStepRecord,
  RunbookAuthoringProposalReview,
} from "../services/contracts";
import { useBitsentryServices } from "../services/context";
import { useTranslation } from "@bitsentry-ce/i18n";
import RunbookProposalArtifact, {
  RunbookProposalListItem,
} from "./RunbookProposalArtifact";
import { SELECTED_ARTIFACT_CARD_CLASS } from "./selectedArtifactCard";
import { actionTypeLabel, stepStatusLabel } from "../runbook/stepLabels";
import { z } from "zod";

type IncidentArtifactsToolCallState = "running" | "done" | "failed";

interface IncidentArtifactsToolCall {
  toolCallId: string;
  toolName: string;
  state: IncidentArtifactsToolCallState;
  input?: JsonInputObject;
  output?: string;
  error?: string;
}

export interface IncidentArtifactsMessage {
  kind: "user" | "agent";
  toolCalls?: IncidentArtifactsToolCall[];
  /** An agent message's progress: "thinking" and "streaming" mean it is still being produced. */
  status?: string;
}

/** An agent message still being produced. Its host gets a new message list on every streamed update. */
function isAgentMessageInProgress(message: IncidentArtifactsMessage): boolean {
  return message.kind === "agent" && (message.status === "thinking" || message.status === "streaming");
}

function collectRunbookProposalArtifacts(
  messages: IncidentArtifactsMessage[],
): RunbookAuthoringProposalReview[] {
  const proposals = messages.flatMap((message) =>
    (message.toolCalls ?? []).flatMap((toolCall) => {
      if (
        toolCall.state !== "done" ||
        (toolCall.toolName !== "propose_runbook_create" &&
          toolCall.toolName !== "propose_runbook_edit") ||
        typeof toolCall.output !== "string"
      ) return [];
      const parsed = safeParseJson(toolCall.output) as Partial<RunbookAuthoringProposalReview> | null;
      if (
        parsed === null ||
        typeof parsed.proposalId !== "string" ||
        parsed.proposedRunbook === undefined ||
        !Array.isArray(parsed.operationDiffs)
      ) return [];
      return [{
        ...parsed,
        artifactId: parsed.artifactId ?? parsed.proposalId,
        artifactVersion: parsed.artifactVersion ?? 1,
        isLatest: parsed.isLatest ?? true,
      } as RunbookAuthoringProposalReview];
    }),
  );
  return [...new Map(proposals.map((proposal) => [proposal.proposalId, proposal])).values()];
}

function markLatestRunbookProposalArtifacts(
  proposals: RunbookAuthoringProposalReview[],
): RunbookAuthoringProposalReview[] {
  const latestByArtifact = new Map<string, number>();
  proposals.forEach((proposal) => {
    latestByArtifact.set(
      proposal.artifactId,
      Math.max(latestByArtifact.get(proposal.artifactId) ?? 0, proposal.artifactVersion),
    );
  });
  return proposals.map((proposal) => ({
    ...proposal,
    isLatest: proposal.artifactVersion === latestByArtifact.get(proposal.artifactId),
  }));
}

interface IncidentArtifactReference {
  key: string;
  resultId: string | null;
  executionId: string | null;
  toolCallId: string;
  runbookId?: string;
  runbookTitle?: string;
  toolState: "running" | "done" | "failed";
  snapshot?: RunbookExecutionRecord | null;
  order: number;
}

export interface IncidentArtifactEntry {
  key: string;
  order: number;
  resultId: string | null;
  executionId: string | null;
  runbookId?: string;
  runbookTitle: string;
  status: RunbookExecutionStatus | "starting";
  toolState: "running" | "done" | "failed";
  startedAt?: string;
  completedAt?: string;
  execution: RunbookExecutionRecord | null;
  latestStep: RunbookExecutionStepRecord | null;
  completedStepCount: number;
  stepCount: number;
  hasStoredSummary: boolean;
}

interface LastKnownArtifactContext {
  resultId?: string | null;
  executionId?: string | null;
  runbookId?: string;
  runbookTitle?: string;
}

interface StoredRunResult {
  id: string;
  executionId?: string;
  incidentThreadId?: string;
  runbookId: string;
  runbookTitle: string;
  status: RunbookExecutionStatus;
  startedAt: string;
  completedAt?: string;
}

interface StoredResultTraceMemory {
  execution: RunbookExecutionRecord | null;
}

type TranslationFn = ReturnType<typeof useTranslation>["t"];

const RESULTS_KEY = "bitsentry_results";
const LEGACY_RESULTS_KEY = "bitsentry_investigations";
const RESULT_TRACES_KEY = "bitsentry_result_traces";
const LEGACY_RESULT_TRACES_KEY = "bitsentry_investigation_traces";
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isUuid(value: string | null | undefined): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

function getUuid(
  record: JsonObject | null,
  key: string,
): string | undefined {
  const value = getString(record, key);
  if (isUuid(value)) return value;
  return undefined;
}

function safeParseJson(input?: string): JsonValue | null {
  if (input === undefined || input.length === 0) return null;
  try {
    return jsonValueSchema.parse(JSON.parse(input));
  } catch {
    return null;
  }
}

function asRecord(value: unknown): JsonObject | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as JsonObject;
}

function getString(
  record: JsonObject | null,
  key: string,
): string | undefined {
  const value = record?.[key];
  if (typeof value !== "string") return undefined;
  if (value.trim().length === 0) return undefined;
  return value;
}

function isExecutionStatus(value: unknown): value is RunbookExecutionStatus {
  return (
    value === "queued" ||
    value === "pending" ||
    value === "running" ||
    value === "claim_expired" ||
    value === "completed" ||
    value === "failed" ||
    value === "cancelled"
  );
}

function isRunbookExecutionRecord(
  value: JsonValue | RunbookExecutionRecord | undefined,
): value is RunbookExecutionRecord {
  const record = asRecord(value);
  return (
    record !== null &&
    typeof record.executionId === "string" &&
    typeof record.runbookId === "string" &&
    typeof record.runbookTitle === "string" &&
    isExecutionStatus(record.status) &&
    typeof record.startedAt === "string" &&
    Array.isArray(record.steps) &&
    record.steps.every(
      (step) => typeof asRecord(step)?.actionId === "string",
    )
  );
}

function actionIcon(type: RunbookActionType) {
  switch (type) {
    case "shell":
      return Terminal;
    case "llm":
      return Bot;
    case "http":
      return Globe;
    case "plugin":
      return Puzzle;
    case "external_source":
      return AlertCircle;
    case "telemetry_existing_entry":
      return BookOpen;
    case "data_source_query":
      return Database;
    case "telemetry_ingest":
      return Loader2;
    case "diagnosis":
      return ScanSearch;
    default:
      return AlertCircle;
  }
}



function isFinishedStatus(status: IncidentArtifactEntry["status"]): boolean {
  return status === "completed" || status === "failed" || status === "cancelled" || status === "claim_expired";
}

function statusClasses(status: IncidentArtifactEntry["status"]): string {
  switch (status) {
    case "starting":
      return "bg-[hsl(var(--info)/0.1)] text-[hsl(var(--info-text))]";
    case "queued":
      return "bg-[hsl(var(--info)/0.1)] text-[hsl(var(--info-text))]";
    case "pending":
      return "bg-[hsl(var(--info)/0.1)] text-[hsl(var(--info-text))]";
    case "awaiting_approval":
    case "running":
      return "bg-[hsl(var(--warning)/0.12)] text-[hsl(var(--warning-text))]";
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

function statusLabel(
  t: TranslationFn,
  status: IncidentArtifactEntry["status"],
): string {
  switch (status) {
    case "awaiting_approval":
      return t("common.results.statusAwaitingApproval");
    case "starting":
      return t("common.incidentArtifactsRail.status.starting");
    case "queued":
      return t("common.incidentArtifactsRail.status.queued");
    case "pending":
      return t("common.incidentArtifactsRail.status.pending");
    case "running":
      return t("common.incidentArtifactsRail.status.running");
    case "claim_expired":
      return t("common.incidentArtifactsRail.status.claimExpired");
    case "completed":
      return t("common.incidentArtifactsRail.status.completed");
    case "failed":
      return t("common.incidentArtifactsRail.status.failed");
    case "cancelled":
      return t("common.incidentArtifactsRail.status.cancelled");
  }
}

function finalOutput(execution: RunbookExecutionRecord | null): string {
  if (execution === null) return "";
  const completed = [...execution.steps]
    .reverse()
    .find(
      (step) => step.status === "completed" && step.output !== undefined,
    );
  return completed?.output ?? "";
}

function hasMarkdownStructureLine(text: string): boolean {
  return text.split("\n").some((line) => {
    const value = line.trimStart();
    const firstCharacter = value[0] ?? "";
    if (firstCharacter === "#") {
      const headingLength = value.indexOf(" ");
      return headingLength > 0 && headingLength <= 6;
    }
    if (["-", "*", "+", ">"].includes(firstCharacter) && value[1] === " ") return true;
    if (value.startsWith("|") && value.lastIndexOf("|") > 0) return true;

    let digitCount = 0;
    while (value[digitCount] >= "0" && value[digitCount] <= "9") digitCount += 1;
    return digitCount > 0 && value[digitCount] === "." && value[digitCount + 1] === " ";
  });
}

function hasDelimitedText(value: string, delimiter: string): boolean {
  const first = value.indexOf(delimiter);
  return first >= 0 && value.indexOf(delimiter, first + delimiter.length) > first + delimiter.length;
}

function hasMarkdownLink(value: string): boolean {
  const labelStart = value.indexOf("[");
  const labelEnd = value.indexOf("](", labelStart + 1);
  const urlEnd = value.indexOf(")", labelEnd + 2);
  return labelStart >= 0 && labelEnd > labelStart + 1 && urlEnd > labelEnd + 2;
}

function looksLikeMarkdown(value: string): boolean {
  const text = value.trim();
  if (text.length === 0 || text.startsWith("{") || text.startsWith("[")) return false;

  return hasMarkdownStructureLine(text)
    || hasDelimitedText(text, "**")
    || hasDelimitedText(text, "`")
    || hasMarkdownLink(text)
    || text.includes("```");
}

function OutputContent({
  value,
  emptyMessage,
}: {
  value: string;
  emptyMessage: string;
}) {
  const text = value;

  if (!text) {
    return (
      <p className="text-xs italic text-muted-foreground">{emptyMessage}</p>
    );
  }

  if (looksLikeMarkdown(text)) {
    return (
      <div className="min-w-0 max-w-full overflow-x-hidden rounded-xl border border-border bg-muted/15 p-3">
        <MarkdownContent content={text} />
      </div>
    );
  }

  const parsed = detectRunOutputFormat(text);
  if (parsed.kind === "json") {
    const lead = parsed.lead.trim();
    return (
      <div className="min-w-0 max-w-full space-y-2 overflow-x-hidden rounded-xl border border-border bg-muted/15 p-3">
        {lead.length > 0 && <p className="whitespace-pre-line text-[13px] leading-5 text-foreground">{lead}</p>}
        <StructuredValue value={parsed.value} />
      </div>
    );
  }

  return (
    <pre className="min-w-0 max-w-full overflow-x-hidden rounded-xl border border-border bg-muted/15 p-3 text-xs whitespace-pre-wrap break-all text-foreground">
      {text}
    </pre>
  );
}

function formatJsonBlock(value: unknown): string {
  return formatJsonBlockForDisplay(value);
}

function sameParameterValues(left: unknown, right: RunbookParameterValues | undefined): boolean {
  if (right === undefined || typeof left !== "object" || left === null || Array.isArray(left)) return false;
  const leftEntries = Object.entries(left as JsonObject);
  const rightEntries = Object.entries(right);
  return leftEntries.length === rightEntries.length && leftEntries.every(([key, value]) => right[key] === value);
}

/**
 * A step's input without the run's parameter values when it only repeats them: they already show under Execution
 * parameters, and a large one (such as findings) would otherwise fill the panel twice.
 */
function stepInputForDisplay(input: JsonValue | undefined, runParameters: RunbookParameterValues | undefined): JsonValue | undefined {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return input;
  if (!("parameterValues" in input) || !sameParameterValues(input.parameterValues, runParameters)) return input;
  return Object.fromEntries(Object.entries(input).filter(([key]) => key !== "parameterValues"));
}

/** A step's output as a short preview: the prose summary, without the JSON payload that follows it. */
function stepOutputPreview(text: string): string {
  const format = detectRunOutputFormat(text);
  return format.kind === "json" ? format.lead.trim() : text;
}

function dataCountLabel(value: JsonContainer, t: ReturnType<typeof useTranslation>["t"]): string {
  if (Array.isArray(value)) return t("common.structured.items", { count: value.length });
  return t("common.structured.fields", { count: Object.keys(value).length });
}

/** A parameter that holds JSON, such as the findings a runbook was given, collapsed to its name and size. */
function ParameterData({ name, value }: { name: string; value: JsonContainer }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  return (
    <div className="min-w-0">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => { setOpen((current) => !current); }}
        className="flex w-full min-w-0 items-center gap-1.5 rounded-md py-0.5 text-left text-[13px] leading-5 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <ChevronRight
          size={14}
          aria-hidden="true"
          className={cn("shrink-0 text-muted-foreground transition-transform", open && "rotate-90")}
        />
        <span className="truncate font-medium text-foreground" title={name}>{readableKey(name)}</span>
        <span className="shrink-0 text-muted-foreground">{`· ${dataCountLabel(value, t)}`}</span>
      </button>
      {open && (
        <div className="mt-1.5 max-h-80 overflow-y-auto overscroll-contain border-l border-border pl-3 [scrollbar-width:thin]">
          <StructuredValue value={value} />
        </div>
      )}
    </div>
  );
}

/**
 * The values a run was started with: plain values as labelled rows, JSON values (lists of findings, records) folded to
 * their name and size so a large payload never stretches the panel.
 */
function ExecutionParameters({ values }: { values: RunbookParameterValues | undefined }) {
  const { t } = useTranslation();
  const entries = Object.entries(values ?? {});
  if (entries.length === 0) {
    return <p className="text-xs italic text-muted-foreground">{t("common.incidentArtifactsRail.empty.params")}</p>;
  }
  return (
    <div className="min-w-0 max-w-full space-y-1.5 overflow-x-hidden rounded-xl border border-border bg-muted/15 p-3">
      {entries.map(([name, raw]) => {
        const data = parseJsonContainer(raw);
        if (data !== null) return <ParameterData key={name} name={name} value={data} />;
        return (
          <dl key={name} className="flex min-w-0 gap-3 text-[13px] leading-5">
            <dt className="w-28 shrink-0 truncate text-muted-foreground" title={name}>{readableKey(name)}</dt>
            <dd className="m-0 min-w-0 flex-1 text-foreground [overflow-wrap:anywhere]">
              {raw.length > 0 ? raw : <span className="text-muted-foreground">{t("common.structured.empty")}</span>}
            </dd>
          </dl>
        );
      })}
    </div>
  );
}

function normalizeStoredRunResult(value: unknown): StoredRunResult | null {
  const record = asRecord(value);
  if (record === null) return null;
  if (typeof record.id !== "string" || record.id.length === 0) return null;
  if (
    typeof record.runbookId !== "string" ||
    record.runbookId.length === 0
  ) {
    return null;
  }
  if (
    typeof record.runbookTitle !== "string" ||
    record.runbookTitle.length === 0
  ) {
    return null;
  }
  if (!isExecutionStatus(record.status)) return null;
  if (typeof record.startedAt !== "string" || record.startedAt.length === 0) {
    return null;
  }

  const result: StoredRunResult = {
    id: record.id,
    runbookId: record.runbookId,
    runbookTitle: record.runbookTitle,
    status: record.status,
    startedAt: record.startedAt,
  };

  if (typeof record.executionId === "string" && record.executionId.length > 0) {
    result.executionId = record.executionId;
  }
  if (
    typeof record.incidentThreadId === "string" &&
    record.incidentThreadId.length > 0
  ) {
    result.incidentThreadId = record.incidentThreadId;
  }
  if (typeof record.completedAt === "string" && record.completedAt.length > 0) {
    result.completedAt = record.completedAt;
  }

  return result;
}

function loadStoredResults(): StoredRunResult[] {
  if (typeof window === "undefined") return [];

  try {
    const raw =
      window.localStorage.getItem(RESULTS_KEY) ??
      window.localStorage.getItem(LEGACY_RESULTS_KEY);
    if (raw === null || raw.length === 0) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((entry) => normalizeStoredRunResult(entry))
      .filter((entry): entry is StoredRunResult => entry !== null);
  } catch {
    return [];
  }
}

function filterStoredResultsForIncident(
  storedResults: StoredRunResult[],
  incidentId?: string | null,
): StoredRunResult[] {
  if (incidentId === undefined || incidentId === null || incidentId.length === 0) {
    return storedResults;
  }

  return storedResults.filter(
    (result) => result.incidentThreadId === incidentId,
  );
}

function normalizedRunbookTitle(title?: string | null): string | null {
  if (typeof title !== "string") return null;
  const trimmed = title.trim().toLowerCase();
  if (trimmed.length === 0) return null;
  return trimmed;
}

function runbookIdentityKey(input: {
  runbookId?: string | null;
  runbookTitle?: string | null;
  executionId?: string | null;
  resultId?: string | null;
  key?: string;
}): string {
  if (input.executionId !== undefined && input.executionId !== null) {
    return `execution:${input.executionId}`;
  }

  if (input.key !== undefined && input.key.startsWith("tool:")) {
    return input.key;
  }

  if (input.runbookId !== undefined && input.runbookId !== null) {
    return `runbook:${input.runbookId}`;
  }

  const normalizedTitle = normalizedRunbookTitle(input.runbookTitle);
  if (normalizedTitle !== null) {
    return `runbook-title:${normalizedTitle}`;
  }

  if (input.resultId !== undefined && input.resultId !== null) {
    return `result:${input.resultId}`;
  }

  return input.key ?? "artifact:unknown";
}

function timestampScore(value?: string): number {
  if (value === undefined || value.length === 0) {
    return Number.NEGATIVE_INFINITY;
  }
  const parsed = Date.parse(value);
  if (Number.isFinite(parsed)) return parsed;
  return Number.NEGATIVE_INFINITY;
}

function artifactStatusPriority(
  status: IncidentArtifactEntry["status"],
): number {
  switch (status) {
    case "awaiting_approval":
      return 6;
    case "running":
      return 5;
    case "queued":
      return 4;
    case "pending":
      return 4;
    case "starting":
      return 3;
    case "failed":
      return 2;
    case "claim_expired":
      return 2;
    case "cancelled":
      return 1;
    case "completed":
      return 0;
  }
}

function runbookIdentityMatches(
  reference: Pick<IncidentArtifactReference, "runbookId" | "runbookTitle">,
  result: Pick<StoredRunResult, "runbookId" | "runbookTitle">,
): boolean {
  if (reference.runbookId !== undefined && result.runbookId.length > 0) {
    return reference.runbookId === result.runbookId;
  }

  const referenceTitle = normalizedRunbookTitle(reference.runbookTitle);
  if (referenceTitle === null) return false;
  return referenceTitle === normalizedRunbookTitle(result.runbookTitle);
}

function preferArtifact(
  current: IncidentArtifactEntry,
  candidate: IncidentArtifactEntry,
): IncidentArtifactEntry {
  const currentRanks = [
    timestampScore(current.startedAt), artifactStatusPriority(current.status),
    timestampScore(current.completedAt), current.order,
  ];
  const candidateRanks = [
    timestampScore(candidate.startedAt), artifactStatusPriority(candidate.status),
    timestampScore(candidate.completedAt), candidate.order,
  ];
  for (const [index, candidateRank] of candidateRanks.entries()) {
    const currentRank = currentRanks[index] ?? 0;
    if (candidateRank !== currentRank) return candidateRank > currentRank ? candidate : current;
  }

  if (candidate.execution !== null && current.execution === null) {
    return candidate;
  }

  if (candidate.execution === null && current.execution !== null) {
    return current;
  }

  return candidate;
}

function collapseArtifactsByRunbook(
  artifacts: IncidentArtifactEntry[],
): IncidentArtifactEntry[] {
  const collapsed = new Map<string, IncidentArtifactEntry>();

  for (const artifact of artifacts) {
    const identityKey = runbookIdentityKey(artifact);
    const previous = collapsed.get(identityKey);
    if (previous === undefined) {
      collapsed.set(identityKey, artifact);
    } else {
      collapsed.set(identityKey, preferArtifact(previous, artifact));
    }
  }

  return [...collapsed.values()].sort((left, right) => {
    const startedDifference =
      timestampScore(right.startedAt) - timestampScore(left.startedAt);
    if (startedDifference !== 0) {
      return startedDifference;
    }

    return right.order - left.order;
  });
}

function loadStoredResultTraces() {
  if (typeof window === "undefined") return {};

  try {
    const raw =
      window.localStorage.getItem(RESULT_TRACES_KEY) ??
      window.localStorage.getItem(LEGACY_RESULT_TRACES_KEY);
    if (raw === null || raw.length === 0) return {};
    const parsed = asRecord(JSON.parse(raw));
    if (parsed === null) return {};

    const traces: Record<string, StoredResultTraceMemory> = {};
    for (const [key, value] of Object.entries(parsed)) {
      const trace = asRecord(value);
      if (trace === null) continue;
      const execution = trace.execution;
      let storedExecution: RunbookExecutionRecord | null = null;
      if (isRunbookExecutionRecord(execution)) {
        storedExecution = execution;
      }
      traces[key] = {
        execution: storedExecution,
      };
    }
    return traces;
  } catch {
    return {};
  }
}

function getLatestStep(
  execution: RunbookExecutionRecord | null,
): RunbookExecutionStepRecord | null {
  if (execution === null || execution.steps.length === 0) return null;
  return (
    execution.steps.find((step) => step.status === "running") ??
    [...execution.steps]
      .reverse()
      .find(
        (step) =>
          step.status === "failed" ||
          step.status === "cancelled" ||
          step.status === "completed",
      ) ??
    execution.steps[0]
  );
}

function stepSelectionKey(step: RunbookExecutionStepRecord): string {
  const actionId = step.actionId ?? step.type;
  return `${String(step.order)}:${actionId}:${step.title}`;
}

function getProviderDisplayName(providerKey: unknown): string | null {
  switch (providerKey) {
    case "claude_code":
      return "Claude Code";
    case "codex":
      return "Codex";
    case "anthropic":
      return "Anthropic";
    case "openai":
      return "OpenAI";
    case "openrouter":
      return "OpenRouter";
    case "gemini":
      return "Gemini";
    case "groq":
      return "Groq";
    case "kilocode":
      return "KiloCode";
    default:
      return null;
  }
}

function getStepProviderSummary(step: RunbookExecutionStepRecord): string | null {
  const providerKey =
    getString(asRecord(step.metadata), "providerKey") ??
    getString(asRecord(step.input), "llmProviderKey");
  const providerName = getProviderDisplayName(providerKey);
  const model =
    getString(asRecord(step.input), "llmModel") ??
    getString(asRecord(step.input), "llmModelTemplate");

  if (providerName !== null && model !== undefined) {
    return `${providerName} • ${model}`;
  }

  return providerName ?? model ?? null;
}

function getStepVisibleOutput(step: RunbookExecutionStepRecord | null): string {
  return step?.output ?? step?.error ?? "";
}

function findStoredResult(
  reference: Pick<
    IncidentArtifactReference,
    "key" | "resultId" | "executionId" | "runbookId" | "runbookTitle"
  >,
  storedResults: StoredRunResult[],
): StoredRunResult | null {
  if (reference.resultId) {
    return storedResults.find((result) => result.id === reference.resultId) ?? null;
  }

  if (reference.executionId) {
    return (
      storedResults.find((result) => result.executionId === reference.executionId) ??
      null
    );
  }

  if (reference.key?.startsWith("tool:")) {
    return null;
  }

  const matches = storedResults.filter((result) =>
    runbookIdentityMatches(reference, result),
  );
  if (matches.length !== 1) return null;
  return matches[0];
}

function artifactSummaryText(
  t: TranslationFn,
  artifact: IncidentArtifactEntry,
): string {
  if (artifact.stepCount > 0) {
    return t("common.incidentArtifactsRail.stepsComplete", {
      completed: artifact.completedStepCount,
      total: artifact.stepCount,
    });
  }

  if (artifact.hasStoredSummary) {
    switch (artifact.status) {
      case "completed":
        return t("common.incidentArtifactsRail.summary.completed");
      case "failed":
        return t("common.incidentArtifactsRail.summary.failed");
      case "claim_expired":
        return t("common.incidentArtifactsRail.summary.claimExpired");
      case "cancelled":
        return t("common.incidentArtifactsRail.summary.cancelled");
      case "running":
        return t("common.incidentArtifactsRail.summary.running");
      case "queued":
      case "pending":
      case "starting":
        return t("common.incidentArtifactsRail.summary.queued");
    }
  }

  if (artifact.executionId) {
    return t("common.incidentArtifactsRail.waitingForSteps");
  }

  return t("common.incidentArtifactsRail.waitingToStart");
}

function artifactEmptyStateCopy(
  t: TranslationFn,
  artifact: IncidentArtifactEntry,
): string {
  if (artifact.execution) {
    return "";
  }

  if (artifact.hasStoredSummary) {
    switch (artifact.status) {
      case "completed":
        return t("common.incidentArtifactsRail.emptyState.completed");
      case "failed":
        return t("common.incidentArtifactsRail.emptyState.failed");
      case "claim_expired":
        return t("common.incidentArtifactsRail.emptyState.claimExpired");
      case "cancelled":
        return t("common.incidentArtifactsRail.emptyState.cancelled");
      case "running":
        return t("common.incidentArtifactsRail.emptyState.running");
      case "queued":
      case "pending":
      case "starting":
        return t("common.incidentArtifactsRail.emptyState.queued");
    }
  }

  return t("common.incidentArtifactsRail.noSnapshotYet");
}

type ArtifactToolCallIdentity = {
  snapshot: RunbookExecutionRecord | null;
  resultId: string | null;
  identityExecutionId: string | null;
  runbookId: string | undefined;
  runbookTitle: string | undefined;
};

function readArtifactToolCallIdentity(
  toolCall: IncidentArtifactsToolCall,
  previousContext: LastKnownArtifactContext,
): ArtifactToolCallIdentity {
  const inputRecord = asRecord(toolCall.input);
  const outputRecord = asRecord(safeParseJson(toolCall.output));
  let snapshot: RunbookExecutionRecord | null = null;
  if (isRunbookExecutionRecord(outputRecord)) snapshot = outputRecord;
  const derivedResultId =
    getUuid(outputRecord, "resultId") ?? getUuid(inputRecord, "resultId");
  const derivedExecutionId =
    getUuid(outputRecord, "executionId") ??
    getUuid(inputRecord, "executionId") ??
    snapshot?.executionId;
  const derivedRunbookId =
    getString(outputRecord, "runbookId") ??
    getString(inputRecord, "runbookId") ??
    snapshot?.runbookId;
  const derivedRunbookTitle =
    getString(outputRecord, "runbookTitle") ??
    getString(inputRecord, "runbookTitle") ??
    snapshot?.runbookTitle;
  let resultId: string | null = derivedResultId ?? null;
  let executionId: string | null = derivedExecutionId ?? null;
  let runbookId: string | undefined = derivedRunbookId;
  let runbookTitle: string | undefined = derivedRunbookTitle;
  if (toolCall.toolName === "get_runbook_execution") {
    resultId = derivedResultId ?? previousContext.resultId ?? null;
    executionId = derivedExecutionId ?? previousContext.executionId ?? null;
    runbookId = derivedRunbookId ?? previousContext.runbookId;
    runbookTitle = derivedRunbookTitle ?? previousContext.runbookTitle;
  }
  return {
    snapshot,
    resultId,
    identityExecutionId: executionId ?? snapshot?.executionId ?? null,
    runbookId,
    runbookTitle,
  };
}

function artifactReferenceKey(
  toolCall: IncidentArtifactsToolCall,
  identity: ArtifactToolCallIdentity,
): string | null {
  if (
    toolCall.toolName === "get_runbook_execution" &&
    identity.resultId === null &&
    identity.identityExecutionId === null &&
    identity.snapshot === null
  ) {
    return null;
  }
  if (
    toolCall.state === "failed" &&
    identity.resultId === null &&
    identity.identityExecutionId === null &&
    identity.snapshot === null
  ) {
    return null;
  }
  if (identity.resultId !== null) return `result:${identity.resultId}`;
  if (identity.identityExecutionId !== null) return `execution:${identity.identityExecutionId}`;
  return `tool:${toolCall.toolCallId}`;
}

function collectArtifactReferences(
  messages: IncidentArtifactsMessage[],
): IncidentArtifactReference[] {
  const refs = new Map<string, IncidentArtifactReference>();
  let order = 0;
  let lastKnownContext: LastKnownArtifactContext | null = null;

  for (const message of messages) {
    if (message.kind !== "agent") continue;

    for (const toolCall of message.toolCalls ?? []) {
      if (
        toolCall.toolName !== "execute_runbook" &&
        toolCall.toolName !== "continue_diagnosis_runbook" &&
        toolCall.toolName !== "get_runbook_execution"
      ) {
        continue;
      }

      const identity = readArtifactToolCallIdentity(toolCall, lastKnownContext ?? {});
      const key = artifactReferenceKey(toolCall, identity);
      if (key === null) continue;
      const previous = refs.get(key);
      const runbookId = identity.runbookId ?? previous?.runbookId;
      const runbookTitle = identity.runbookTitle ?? previous?.runbookTitle;

      refs.set(key, {
        key,
        resultId: identity.resultId,
        executionId: identity.identityExecutionId,
        toolCallId: toolCall.toolCallId,
        runbookId,
        runbookTitle,
        toolState: toolCall.state,
        snapshot: identity.snapshot ?? previous?.snapshot ?? null,
        order: previous?.order ?? order,
      });

      lastKnownContext = {
        resultId: identity.resultId,
        executionId: identity.identityExecutionId,
        runbookId,
        runbookTitle,
      };

      order += 1;
    }
  }

  return [...refs.values()].sort((left, right) => right.order - left.order);
}

function mergeStoredResultsIntoReferences(
  references: IncidentArtifactReference[],
  storedResults: StoredRunResult[],
): IncidentArtifactReference[] {
  const merged = new Map(references.map((reference) => [reference.key, reference]));
  const resultsByRecency = [...storedResults].sort(
    (left, right) =>
      timestampScore(right.startedAt) - timestampScore(left.startedAt),
  );

  for (const result of resultsByRecency) {
    const existingReference = [...merged.values()].find((reference) => {
      if (reference.resultId !== null) {
        return reference.resultId === result.id;
      }

      if (reference.executionId !== null) {
        return result.executionId === reference.executionId;
      }

      return false;
    });

    let unresolvedRunbookCandidates: IncidentArtifactReference[] = [];
    if (existingReference === undefined) {
      unresolvedRunbookCandidates = [...merged.values()]
        .filter(
          (reference) =>
            reference.resultId === null &&
            reference.executionId === null &&
            runbookIdentityMatches(reference, result),
        )
        .sort((left, right) => right.order - left.order);
    }

    const adoptedReference =
      existingReference ?? unresolvedRunbookCandidates[0] ?? null;
    const key = adoptedReference?.key ?? `result:${result.id}`;
    const previous = adoptedReference ?? merged.get(key);
    let executionId: string | null = previous?.executionId ?? null;
    if (isUuid(result.executionId)) {
      executionId = result.executionId;
    }

    merged.set(key, {
      key,
      resultId: result.id,
      executionId,
      toolCallId: previous?.toolCallId ?? key,
      runbookId: result.runbookId,
      runbookTitle: result.runbookTitle,
      toolState: previous?.toolState ?? "done",
      snapshot: previous?.snapshot ?? null,
      order: previous?.order ?? Number.MAX_SAFE_INTEGER,
    });
  }

  return [...merged.values()].sort((left, right) => right.order - left.order);
}

export function countIncidentArtifacts(
  messages: IncidentArtifactsMessage[],
  incidentId?: string | null,
): number {
  const keys = new Set<string>();
  const references = collectArtifactReferences(messages);
  let mergedReferences = references;
  if (incidentId !== undefined && incidentId !== null && incidentId.length > 0) {
    mergedReferences = mergeStoredResultsIntoReferences(
      references,
      filterStoredResultsForIncident(loadStoredResults(), incidentId),
    );
  }

  for (const reference of mergedReferences) {
    keys.add(runbookIdentityKey(reference));
  }
  for (const proposal of collectRunbookProposalArtifacts(messages)) {
    keys.add(`proposal:${proposal.artifactId}`);
  }

  return keys.size;
}

function ArtifactListItem({
  artifact,
  isSelected,
  onSelect,
}: {
  artifact: IncidentArtifactEntry;
  isSelected: boolean;
  onSelect: () => void;
}) {
  const { t } = useTranslation();
  const isPendingExecution =
    artifact.status === "running" || artifact.status === "starting";
  let StatusIcon = FileText;
  if (isPendingExecution) {
    StatusIcon = Loader2;
  }
  let itemClassName = "border-border bg-muted/10 hover:bg-muted/20";
  if (isSelected) {
    itemClassName = SELECTED_ARTIFACT_CARD_CLASS;
  }
  let iconClassName = "text-muted-foreground";
  if (isPendingExecution) {
    iconClassName = "text-primary";
  }

  return (
    <button
      type="button"
      onClick={onSelect}
      aria-current={isSelected ? "true" : undefined}
      className={cn(
        "w-full rounded-2xl border p-3 text-left transition-colors",
        itemClassName,
      )}
    >
      <div className="flex items-start gap-3">
        <div className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-xl border border-border/70 bg-background">
          <StatusIcon size={15} className={iconClassName} />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <div className="truncate text-sm font-medium">
              {artifact.runbookTitle}
            </div>
            <span
              className={cn(
                "rounded-full px-2 py-0.5 text-xs font-medium",
                statusClasses(artifact.status),
              )}
            >
              {statusLabel(t, artifact.status)}
            </span>
          </div>
          <div className="mt-1 text-xs text-muted-foreground">
            {artifactSummaryText(t, artifact)}
          </div>
          {artifact.latestStep !== null && (
            <div className="mt-2 flex items-center gap-2 text-xs text-foreground">
              <ArrowRight size={12} className="text-muted-foreground" />
              <span className="truncate">
                {artifact.latestStep.title ||
                  t("common.incidentArtifactsRail.stepNumber", {
                    order: artifact.latestStep.order,
                  })}
              </span>
              <span className="text-muted-foreground">
                {stepStatusLabel(t, artifact.latestStep.status)}
              </span>
            </div>
          )}
        </div>
      </div>
    </button>
  );
}

const EMPTY_ARTIFACT_CLASS = cn(
  "rounded-2xl border border-dashed border-border/70 bg-muted/10 px-6",
  "text-center text-sm text-muted-foreground",
);
const EMPTY_ARTIFACT_PANEL_CLASS = "flex h-full items-center justify-center";
const ARTIFACT_DETAILS_CLASS = cn(
  "rounded-2xl border border-border bg-card",
);
const ARTIFACT_DETAILS_FLOW_CLASS = "flex min-w-0 flex-col overflow-hidden";
const ARTIFACT_DETAILS_PANEL_CLASS = "flex h-full min-w-0 flex-col overflow-hidden";
const ARTIFACT_STEPS_GRID_CLASS =
  "grid min-h-0 flex-1 grid-rows-[minmax(0,1fr)_minmax(180px,0.9fr)]";
const ARTIFACT_OUTPUT_FLOW_CLASS = "min-w-0 overflow-x-hidden border-t border-border px-4 py-4";
const ARTIFACT_OUTPUT_PANEL_CLASS = cn(
  "min-h-0 min-w-0 overflow-y-auto overflow-x-hidden",
  "border-t border-border px-4 py-4",
);

function reconcileSelectedStepKey(
  artifact: IncidentArtifactEntry | null,
  selectedStepKey: string | null,
): string | null {
  const execution = artifact?.execution ?? null;
  if (execution === null) return null;
  const selectedStillExists = execution.steps.some(
    (step) => stepSelectionKey(step) === selectedStepKey,
  );
  if (selectedStillExists) return selectedStepKey;
  const preferred =
    execution.steps.find((step) => step.status === "running") ??
    artifact?.latestStep ??
    execution.steps[0] ??
    null;
  return preferred === null ? null : stepSelectionKey(preferred);
}

function ArtifactDetails({
  artifact,
  layout,
}: {
  artifact: IncidentArtifactEntry | null;
  layout: RunbookResultsLayout;
}) {
  const { t } = useTranslation();
  const flow = layout === "flow";
  const [selectedStepKey, setSelectedStepKey] = useState<string | null>(null);
  const [previousArtifact, setPreviousArtifact] = useState<
    IncidentArtifactEntry | null | undefined
  >(undefined);
  if (previousArtifact !== artifact) {
    setPreviousArtifact(artifact);
    setSelectedStepKey(reconcileSelectedStepKey(artifact, selectedStepKey));
  }

  const selectedStep =
    artifact?.execution?.steps.find(
      (step) => stepSelectionKey(step) === selectedStepKey,
    ) ??
    artifact?.execution?.steps.find((step) => step.status === "running") ??
    artifact?.latestStep ??
    artifact?.execution?.steps[0] ??
    null;
  const selectedInput = formatJsonBlock(
    stepInputForDisplay(selectedStep?.input, artifact?.execution?.parameterValues),
  );
  let selectedOutput = finalOutput(artifact?.execution ?? null);
  if (selectedStep !== null) {
    selectedOutput = getStepVisibleOutput(selectedStep);
  }

  if (artifact === null) {
    return (
      <div
        className={cn(
          EMPTY_ARTIFACT_CLASS,
          flow ? "py-6" : EMPTY_ARTIFACT_PANEL_CLASS,
        )}
      >
        {t("common.incidentArtifactsRail.selectARunbookExecutionTo")}
      </div>
    );
  }

  let stepsLabel = t("common.incidentArtifactsRail.liveSteps");
  if (isFinishedStatus(artifact.status)) {
    stepsLabel = t("common.incidentArtifactsRail.steps");
  }

  return (
    <div
      className={cn(
        ARTIFACT_DETAILS_CLASS,
        flow ? ARTIFACT_DETAILS_FLOW_CLASS : ARTIFACT_DETAILS_PANEL_CLASS,
      )}
    >
      <div className={cn("border-b border-border px-4", flow ? "py-2" : "py-3")}>
        {/* In the flow layout the selected run's card sits right above, with the same title and status. */}
        {!flow && (
          <div className="mb-1 flex flex-wrap items-center gap-2">
            <div className="text-sm font-semibold">{artifact.runbookTitle}</div>
            <span
              className={cn(
                "rounded-full px-2 py-0.5 text-xs font-medium",
                statusClasses(artifact.status),
              )}
            >
              {statusLabel(t, artifact.status)}
            </span>
          </div>
        )}
        <div className="text-xs text-muted-foreground">
          {artifact.executionId !== null &&
            t("common.incidentArtifactsRail.executionShortId", {
              shortId: artifact.executionId.slice(0, 8),
            })}
          {artifact.executionId === null &&
            t("common.incidentArtifactsRail.pendingExecution")}
        </div>
      </div>

      <div
        className={cn(!flow && ARTIFACT_STEPS_GRID_CLASS)}
      >
        <div className={cn("px-4 py-4", !flow && "min-h-0 overflow-y-auto")}>
          <div className="mb-3 flex items-center justify-between text-xs font-medium uppercase tracking-[0.06em] text-muted-foreground">
            <span>
              {stepsLabel}
            </span>
            <span>
              {artifact.completedStepCount}/{artifact.stepCount || 0}
            </span>
          </div>

          <div className="space-y-2">
            {artifact.execution?.steps.map((step, stepIndex) => {
              const Icon = actionIcon(step.type);
              // Positions count from one; stored step orders start at zero on the Dashboard and at one on Desktop.
              const position = stepIndex + 1;
              const stepKey = stepSelectionKey(step);
              let isActive = false;
              if (selectedStep !== null) {
                isActive = stepSelectionKey(selectedStep) === stepKey;
              }
              let stepButtonClassName =
                "border-border bg-muted/10 hover:bg-muted/20";
              if (isActive) {
                stepButtonClassName = "border-primary bg-primary/5";
              }
              const providerSummary = getStepProviderSummary(step);
              const outputPreview = stepOutputPreview(getStepVisibleOutput(step));

              return (
                <button
                  key={stepKey}
                  type="button"
                  aria-pressed={isActive}
                  onClick={() => { setSelectedStepKey(stepKey); }}
                  className={cn(
                    "w-full rounded-xl border px-3 py-2 text-left transition-colors",
                    stepButtonClassName,
                  )}
                >
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-mono tabular-nums text-muted-foreground">
                      {position}
                    </span>
                    <Icon size={13} className="text-muted-foreground" />
                    <span className="truncate text-sm font-medium">
                      {step.title ||
                        t("common.incidentArtifactsRail.stepNumber", {
                          order: position,
                        })}
                    </span>
                  </div>
                  <div className="mt-1 text-xs text-muted-foreground">
                    {actionTypeLabel(t, step.type)} •{" "}
                    {stepStatusLabel(t, step.status)}
                  </div>
                  {providerSummary !== null && (
                    <div className="mt-1 text-xs text-muted-foreground">
                      {providerSummary}
                    </div>
                  )}
                  {step.error !== undefined && step.error.length > 0 && (
                    <div className="mt-2 text-xs text-destructive">
                      {step.error}
                    </div>
                  )}
                  {isActive &&
                    (step.error === undefined || step.error.length === 0) &&
                    outputPreview.length > 0 && (
                    <div className="mt-2 line-clamp-4 text-xs text-muted-foreground">
                      {outputPreview}
                    </div>
                  )}
                </button>
              );
            })}

            {artifact.execution === null && (
              <div className="rounded-xl border border-dashed border-border/70 bg-muted/10 px-3 py-4 text-sm text-muted-foreground">
                {artifactEmptyStateCopy(t, artifact)}
              </div>
            )}
          </div>
        </div>

        <div
          className={cn(
            flow ? ARTIFACT_OUTPUT_FLOW_CLASS : ARTIFACT_OUTPUT_PANEL_CLASS,
          )}
        >
          <div className="space-y-3">
            <div>
              <div className="mb-2 text-xs font-medium uppercase tracking-[0.06em] text-muted-foreground">
                {t("common.incidentArtifactsRail.executionParameters")}
              </div>
              <ExecutionParameters values={artifact.execution?.parameterValues} />
            </div>
            <div>
              <div className="mb-2 text-xs font-medium uppercase tracking-[0.06em] text-muted-foreground">
                {t("common.incidentArtifactsRail.input")}
              </div>
              <OutputContent
                value={selectedInput}
                emptyMessage={t("common.incidentArtifactsRail.empty.input")}
              />
            </div>
            <div className="text-xs font-medium uppercase tracking-[0.06em] text-muted-foreground">
              {t("common.incidentArtifactsRail.output")}
            </div>
            <OutputContent
              value={selectedOutput}
              emptyMessage={t("common.incidentArtifactsRail.empty.output")}
            />
            <StructuredOutputDisplay
              metadata={selectedStep?.metadata}
              structuredOutput={selectedStep?.structuredOutput}
            />
          </div>
        </div>
      </div>
    </div>
  );
}

/** What a host needs from Runbook results without owning their data: the list size and what waits for a person. */
interface RunbookResultsSummary {
  /** Runs and latest drafts in the list. */
  count: number;
  /** Runs that ended in failure. */
  failedRuns: Array<{ key: string; title: string; completedSteps: number; totalSteps: number }>;
  /** Latest drafts that wait for an approve, revise or reject decision. */
  pendingDrafts: Array<{ proposalId: string; title: string; version: number; kind: RunbookAuthoringProposalKind }>;
}

/**
 * Which run or draft a person has open, with the drafts last loaded. It lives in the host, so a rail that unmounts
 * its results while closed reopens on the same choice. It resets when the incident changes.
 */
export function useRunbookResultsSelection(incidentId?: string | null) {
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [liveProposals, setLiveProposals] = useState<RunbookAuthoringProposalReview[]>([]);
  const [selectedProposalId, setSelectedProposalId] = useState<string | null>(null);
  const [showProposalDetails, setShowProposalDetails] = useState(true);
  const previousArtifactKeysRef = useRef<string>("");
  const previousProposalCountRef = useRef(0);
  const viewingProposalHistoryRef = useRef(false);

  const [previousIncidentId, setPreviousIncidentId] = useState(incidentId);
  if (previousIncidentId !== incidentId) {
    setPreviousIncidentId(incidentId);
    setLiveProposals([]);
    setSelectedProposalId(null);
    setShowProposalDetails(false);
  }
  useEffect(() => {
    previousProposalCountRef.current = 0;
    viewingProposalHistoryRef.current = false;
  }, [incidentId]);

  return {
    selectedKey,
    setSelectedKey,
    liveProposals,
    setLiveProposals,
    selectedProposalId,
    setSelectedProposalId,
    showProposalDetails,
    setShowProposalDetails,
    previousArtifactKeysRef,
    previousProposalCountRef,
    viewingProposalHistoryRef,
  };
}

type RunbookResultsSelection = ReturnType<typeof useRunbookResultsSelection>;

/**
 * The data and the selection of Runbook results: the runs and drafts of one incident, which one is open, and the
 * automatic choices (a run in progress, a new draft). A host reads the summary and renders `RunbookResultsView`.
 */
export function useRunbookResults({
  messages,
  incidentId,
  sessionId,
  selection,
}: {
  messages: IncidentArtifactsMessage[];
  incidentId?: string | null;
  sessionId?: string | null;
  selection: RunbookResultsSelection;
}) {
  const { t } = useTranslation();
  const { runbooks, agent } = useBitsentryServices();
  const [executionMap, setExecutionMap] = useState<
    Record<string, RunbookExecutionRecord>
  >({});
  // Read on first render, so a reopened rail finds a run kept only in storage before selection runs.
  const [storedResults, setStoredResults] = useState(loadStoredResults);
  const [storedTraces, setStoredTraces] = useState(loadStoredResultTraces);
  const {
    selectedKey,
    setSelectedKey,
    liveProposals,
    setLiveProposals,
    selectedProposalId,
    setSelectedProposalId,
    showProposalDetails,
    setShowProposalDetails,
    previousArtifactKeysRef,
    previousProposalCountRef,
    viewingProposalHistoryRef,
  } = selection;
  const proposalRefreshRequestRef = useRef(0);
  const currentIncidentIdRef = useRef(incidentId);

  const collectedProposals = useMemo(
    () => collectRunbookProposalArtifacts(messages),
    [messages],
  );
  // Same ids and versions are the same proposals, so a streamed update keeps the list (and the open draft) as it was.
  const proposalKey = collectedProposals.map((proposal) => `${proposal.proposalId}@${String(proposal.artifactVersion)}`).join("|");
  const [keyedProposals, setKeyedProposals] = useState({ key: proposalKey, proposals: collectedProposals });
  if (keyedProposals.key !== proposalKey) setKeyedProposals({ key: proposalKey, proposals: collectedProposals });
  const messageProposals = keyedProposals.key === proposalKey ? keyedProposals.proposals : collectedProposals;
  const proposals = useMemo(
    () => markLatestRunbookProposalArtifacts([
      ...new Map(
        [...messageProposals, ...liveProposals].map((proposal) => [proposal.proposalId, proposal]),
      ).values(),
    ]).sort((left, right) => right.artifactVersion - left.artifactVersion),
    [liveProposals, messageProposals],
  );

  const refreshProposals = useCallback(async () => {
    if (agent === undefined || incidentId === undefined || incidentId === null || incidentId.length === 0) return;
    const requestId = proposalRefreshRequestRef.current + 1;
    proposalRefreshRequestRef.current = requestId;
    const requestedIncidentId = incidentId;
    const request = { sessionId: sessionId ?? undefined, incidentThreadId: incidentId };
    try {
      const nextProposals = await agent.listRunbookAuthoringProposals(request);
      // Separate ifs: the React Compiler can't lower `||` inside a try.
      if (proposalRefreshRequestRef.current !== requestId) return;
      if (currentIncidentIdRef.current !== requestedIncidentId) return;
      setLiveProposals(nextProposals);
    } catch {
      // Message summaries still keep the artifact view available while a
      // just-finished agent session is settling.
    }
  }, [agent, incidentId, sessionId, setLiveProposals]);

  useEffect(() => {
    currentIncidentIdRef.current = incidentId;
    proposalRefreshRequestRef.current += 1;
  }, [incidentId]);

  // What can change the proposal list, as values that stay the same while a reply streams: the proposals the messages
  // already carry, and how many agent turns have finished. A request per streamed update would flood the IPC channel
  // (240 requests a minute are allowed). Actions on a proposal refresh through `refreshProposals` directly.
  const finishedAgentTurns = messages.filter(
    (message) => message.kind === "agent" && !isAgentMessageInProgress(message),
  ).length;
  useEffect(() => {
    void refreshProposals();
  }, [refreshProposals, proposalKey, finishedAgentTurns]);

  useEffect(() => {
    const proposalCountIncreased = proposals.length > previousProposalCountRef.current;
    previousProposalCountRef.current = proposals.length;
    if (proposals.length === 0) {
      setSelectedProposalId(null);
      viewingProposalHistoryRef.current = false;
      setShowProposalDetails(false);
      return;
    }
    if (proposalCountIncreased) setShowProposalDetails(true);
    if (!showProposalDetails && !proposalCountIncreased) return;
    const selected = proposals.find((proposal) => proposal.proposalId === selectedProposalId);
    if (selected === undefined || !viewingProposalHistoryRef.current) {
      let latest = proposals.find((proposal) => proposal.isLatest) ?? proposals[0];
      if (selected !== undefined) {
        latest = proposals.find(
          (proposal) => proposal.artifactId === selected.artifactId && proposal.isLatest,
        ) ?? selected;
      }
      setSelectedProposalId(latest.proposalId);
      viewingProposalHistoryRef.current = false;
    }
  }, [proposals, selectedProposalId, showProposalDetails, setSelectedProposalId, setShowProposalDetails, previousProposalCountRef, viewingProposalHistoryRef]);

  useEffect(() => {
    const refreshStoredRunbookArtifacts = () => {
      setStoredResults(loadStoredResults());
      setStoredTraces(loadStoredResultTraces());
    };

    window.addEventListener(
      "bitsentry:results-updated",
      refreshStoredRunbookArtifacts,
    );

    return () => {
      window.removeEventListener(
        "bitsentry:results-updated",
        refreshStoredRunbookArtifacts,
      );
    };
  }, []);

  const incidentStoredResults = useMemo(
    () => filterStoredResultsForIncident(storedResults, incidentId),
    [incidentId, storedResults],
  );

  const references = useMemo(() => {
    return mergeStoredResultsIntoReferences(
      collectArtifactReferences(messages),
      incidentStoredResults,
    );
  }, [incidentStoredResults, messages]);

  const trackedExecutionIds = useMemo(() => {
    const ids = new Set<string>();

    for (const reference of references) {
      if (isUuid(reference.executionId)) {
        ids.add(reference.executionId);
      }

      const storedResult = findStoredResult(reference, incidentStoredResults);
      if (isUuid(storedResult?.executionId)) {
        ids.add(storedResult.executionId);
      }
    }

    return [...ids];
  }, [incidentStoredResults, references]);

  const inlineExecutionMap = useMemo<Record<string, RunbookExecutionRecord>>(
    () =>
      Object.fromEntries(
        references
          .filter(
            (
              reference,
            ): reference is IncidentArtifactReference & {
              executionId: string;
              snapshot: RunbookExecutionRecord;
            } => Boolean(reference.executionId && reference.snapshot),
          )
          .map((reference) => [reference.executionId, reference.snapshot]),
      ),
    [references],
  );
  const executionLookup = useMemo<Record<string, RunbookExecutionRecord>>(
    () => ({ ...executionMap, ...inlineExecutionMap }),
    [executionMap, inlineExecutionMap],
  );

  useEffect(() => {
    if (!runbooks || trackedExecutionIds.length === 0) return;

    let cancelled = false;
    const executionIdsToFetch = trackedExecutionIds.filter(isUuid);

    if (executionIdsToFetch.length === 0) return;

    void Promise.all(
      executionIdsToFetch.map(async (executionId) => [
        executionId,
        await runbooks.getExecution(executionId).catch(() => null),
      ]),
    ).then((results) => {
      if (cancelled) return;

      const nextEntries = results.filter(
        (entry): entry is [string, RunbookExecutionRecord] => Boolean(entry[1]),
      );

      if (nextEntries.length === 0) return;

      setExecutionMap((prev) => ({
        ...prev,
        ...Object.fromEntries(nextEntries),
      }));
    });

    return () => {
      cancelled = true;
    };
  }, [runbooks, trackedExecutionIds]);

  useEffect(() => {
    if (!runbooks || trackedExecutionIds.length === 0) return;

    const trackedSet = new Set(trackedExecutionIds);
    return runbooks.onExecutionEvent(({ executionId, execution }) => {
      if (!trackedSet.has(executionId)) return;

      setExecutionMap((prev) => ({
        ...prev,
        [executionId]: execution,
      }));
    });
  }, [runbooks, trackedExecutionIds]);

  const rawArtifacts = useMemo<IncidentArtifactEntry[]>(
    () =>
      references.map((reference) => {
        const fallbackResult = findStoredResult(
          reference,
          incidentStoredResults,
        );
        const resolvedExecutionId =
          reference.executionId ?? fallbackResult?.executionId ?? null;
        let storedExecutionForResult: RunbookExecutionRecord | null = null;
        if (reference.resultId !== null) {
          storedExecutionForResult =
            storedTraces[reference.resultId]?.execution ?? null;
        }
        let storedExecutionById: RunbookExecutionRecord | null = null;
        if (resolvedExecutionId !== null) {
          storedExecutionById = executionLookup[resolvedExecutionId] ?? null;
        }
        let matchingStoredExecution: RunbookExecutionRecord | null = null;
        if (resolvedExecutionId !== null) {
          matchingStoredExecution =
            Object.values(storedTraces).find(
              (trace) => trace.execution?.executionId === resolvedExecutionId,
            )?.execution ?? null;
        }
        const fallbackExecution =
          storedExecutionById ??
          reference.snapshot ??
          storedExecutionForResult ??
          matchingStoredExecution ??
          null;
        const execution = fallbackExecution ?? null;
        const latestStep = getLatestStep(execution);
        let completedStepCount = 0;
        let stepCount = 0;
        if (execution !== null) {
          completedStepCount = execution.steps.filter(
            (step) => step.status === "completed",
          ).length;
          stepCount = execution.steps.length;
        }

        let status: IncidentArtifactEntry["status"] = "starting";
        if (resolvedExecutionId !== null) {
          status = "pending";
        }
        if (reference.toolState === "failed") {
          status = "failed";
        }
        if (fallbackResult !== null) {
          status = fallbackResult.status;
        }
        if (execution !== null) {
          status = execution.status;
        }

        return {
          key: reference.key,
          order: reference.order,
          resultId: reference.resultId ?? fallbackResult?.id ?? null,
          executionId: execution?.executionId ?? resolvedExecutionId,
          runbookId: execution?.runbookId ?? reference.runbookId,
          runbookTitle:
            execution?.runbookTitle ??
            fallbackResult?.runbookTitle ??
            reference.runbookTitle ??
            t("common.incidentArtifactsRail.fallbackRunbookExecution"),
          status,
          toolState: reference.toolState,
          startedAt: execution?.startedAt ?? fallbackResult?.startedAt,
          completedAt: execution?.completedAt ?? fallbackResult?.completedAt,
          execution,
          latestStep,
          completedStepCount,
          stepCount,
          hasStoredSummary: fallbackResult !== null,
        };
      }),
    [executionLookup, incidentStoredResults, references, storedTraces, t],
  );

  const artifacts = useMemo(
    () => collapseArtifactsByRunbook(rawArtifacts),
    [rawArtifacts],
  );

  useEffect(() => {
    if (artifacts.length === 0) {
      setSelectedKey(null);
      return;
    }

    const selectedStillExists = artifacts.some(
      (artifact) => artifact.key === selectedKey,
    );
    const artifactKeys = artifacts.map((artifact) => artifact.key).join("\n");
    const artifactKeysChanged = artifactKeys !== previousArtifactKeysRef.current;
    previousArtifactKeysRef.current = artifactKeys;

    const preferred =
      artifacts.find(
        (artifact) =>
          artifact.status === "queued" ||
          artifact.status === "running" ||
          artifact.status === "pending",
      ) ?? artifacts[0];

    if (selectedStillExists) {
      const selectedArtifact = artifacts.find(
        (artifact) => artifact.key === selectedKey,
      );
      if (
        artifactKeysChanged &&
        selectedArtifact !== undefined &&
        preferred.key !== selectedArtifact.key &&
        selectedArtifact.status !== "queued" &&
        selectedArtifact.status !== "running" &&
        selectedArtifact.status !== "pending"
      ) {
        setSelectedKey(preferred.key);
      }
      return;
    }

    setSelectedKey(preferred.key);
  }, [artifacts, selectedKey, setSelectedKey, previousArtifactKeysRef]);

  const selectedArtifact =
    artifacts.find((artifact) => artifact.key === selectedKey) ?? null;
  const latestProposals = proposals.filter((proposal) => proposal.isLatest);
  const selectedProposal =
    proposals.find((proposal) => proposal.proposalId === selectedProposalId) ?? null;

  const selectRun = (key: string) => {
    setSelectedKey(key);
    setSelectedProposalId(null);
    viewingProposalHistoryRef.current = false;
    setShowProposalDetails(false);
  };
  /** Opens the newest version of a draft, the way picking it in the list does. */
  const selectDraft = (proposalId: string) => {
    setSelectedProposalId(proposalId);
    viewingProposalHistoryRef.current = false;
    setShowProposalDetails(true);
  };
  /** Opens one version from the version picker; an older version is kept while the list refreshes. */
  const selectDraftVersion = (proposalId: string) => {
    const proposal = proposals.find((candidate) => candidate.proposalId === proposalId);
    setSelectedProposalId(proposalId);
    viewingProposalHistoryRef.current = proposal?.isLatest === false;
    setShowProposalDetails(true);
  };

  const summary: RunbookResultsSummary = {
    count: artifacts.length + latestProposals.length,
    failedRuns: artifacts
      .filter((artifact) => artifact.status === "failed")
      .map((artifact) => ({
        key: artifact.key,
        title: artifact.runbookTitle,
        completedSteps: artifact.completedStepCount,
        totalSteps: artifact.stepCount,
      })),
    pendingDrafts: latestProposals
      .filter((proposal) => proposal.status === "pending_approval")
      .map((proposal) => ({
        proposalId: proposal.proposalId,
        title: proposal.proposedRunbook.title,
        version: proposal.artifactVersion,
        kind: proposal.kind,
      })),
  };

  return {
    agent,
    incidentId,
    sessionId,
    artifacts,
    proposals,
    latestProposals,
    selectedKey,
    selectedArtifact,
    selectedProposal,
    showProposalDetails,
    summary,
    selectRun,
    selectDraft,
    selectDraftVersion,
    refreshProposals,
  };
}
const runbookResultsLayoutSchema = z.enum([
  "fill",
  "flow",
]);

export type RunbookResults = ReturnType<typeof useRunbookResults>;

/**
 * How Runbook Results use the space they are given. "fill" is the full-height rail: the list and the details share a
 * box of fixed height and scroll inside it. "flow" takes the natural height, the list first and then the selected run
 * or draft, with nothing scrolling on its own, for a host that scrolls the whole page, such as the Artifacts panel.
 */
export type RunbookResultsLayout = z.infer<typeof runbookResultsLayoutSchema>;

/**
 * The run list, the details of the selected run and the review of the selected draft. It has no frame of its own:
 * the host gives it a box, with a height for "fill" and without one for "flow".
 */
export function RunbookResultsView({
  results,
  onRevisionRequested,
  layout = runbookResultsLayoutSchema.enum.fill,
}: {
  results: RunbookResults;
  onRevisionRequested?: (requestedEdit: string) => void;
  layout?: RunbookResultsLayout;
}) {
  const { t } = useTranslation();
  const {
    agent,
    incidentId,
    sessionId,
    artifacts,
    proposals,
    latestProposals,
    selectedKey,
    selectedArtifact,
    selectedProposal,
    showProposalDetails,
    selectRun,
    selectDraft,
    selectDraftVersion,
    refreshProposals,
  } = results;

  const list = (
    <div className="space-y-2">
      {latestProposals.map((proposal) => (
        <RunbookProposalListItem
          key={proposal.artifactId}
          proposal={proposal}
          isSelected={selectedProposal?.artifactId === proposal.artifactId}
          onSelect={() => { selectDraft(proposal.proposalId); }}
        />
      ))}
      {artifacts.map((artifact) => (
        <ArtifactListItem
          key={artifact.key}
          artifact={artifact}
          isSelected={artifact.key === selectedKey}
          onSelect={() => { selectRun(artifact.key); }}
        />
      ))}

      {artifacts.length === 0 && latestProposals.length === 0 && (
        <div className="rounded-2xl border border-dashed border-border/70 bg-muted/10 px-4 py-5 text-sm text-muted-foreground">
          {t("common.incidentArtifactsRail.whenTheIncidentAgentExecutes")}
        </div>
      )}
    </div>
  );

  // Separate branches, not one ternary: the React Compiler memoizes each on its own inputs, so the open draft keeps
  // its element while a streamed update changes the selected run.
  let details: ReactNode;
  if (!showProposalDetails || selectedProposal === null) {
    details = <ArtifactDetails artifact={selectedArtifact} layout={layout} />;
  } else if (agent === undefined) {
    details = (
      <div className="rounded-2xl border border-border p-4 text-sm text-muted-foreground">
        {t(
          "common.incidentArtifactsRail.proposal.actionsUnavailableInClient",
        )}
      </div>
    );
  } else {
    details = (
      <RunbookProposalArtifact
        key={selectedProposal.proposalId}
        agent={agent}
        incidentId={incidentId ?? ""}
        sessionId={sessionId ?? undefined}
        proposals={proposals}
        selectedProposal={selectedProposal}
        onSelect={selectDraftVersion}
        onRefresh={refreshProposals}
        onRevisionRequested={onRevisionRequested}
      />
    );
  }

  if (layout === "flow") {
    return (
      <div className="space-y-3">
        <div data-tour="incidents-artifacts-list">{list}</div>
        <div data-tour="incidents-artifacts-detail">{details}</div>
      </div>
    );
  }

  return (
    <div className="grid min-h-0 flex-1 grid-rows-[minmax(180px,0.9fr)_minmax(0,1.4fr)]">
      <div
        data-tour="incidents-artifacts-list"
        className="min-h-0 overflow-y-auto px-4 py-4"
      >
        {list}
      </div>

      <div
        data-tour="incidents-artifacts-detail"
        className="min-h-0 px-4 pb-4"
      >
        {details}
      </div>
    </div>
  );
}

type RailProps = {
  isOpen: boolean;
  onClose: () => void;
  messages: IncidentArtifactsMessage[];
  incidentId?: string | null;
  sessionId?: string | null;
  onRevisionRequested?: (requestedEdit: string) => void;
};

function IncidentArtifactsRailBody({
  onClose,
  messages,
  incidentId,
  sessionId,
  onRevisionRequested,
  selection,
}: Omit<RailProps, "isOpen"> & { selection: RunbookResultsSelection }) {
  const { t } = useTranslation();
  const results = useRunbookResults({ messages, incidentId, sessionId, selection });

  return (
    <>
      <div className="flex items-center gap-3 border-b border-border px-4 py-3">
        <div className="flex size-9 items-center justify-center rounded-2xl border border-border bg-muted/20">
          <FileText size={16} className="text-muted-foreground" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="text-sm font-semibold">
            {t("common.incidentArtifactsRail.runbookResults")}
          </div>
          <div className="text-xs text-muted-foreground">
            {t("common.incidentArtifactsRail.runbookExecutionCount", {
              count: results.summary.count,
            })}
          </div>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="flex size-8 items-center justify-center rounded-xl border border-border text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          aria-label={t("common.incidentArtifactsRail.closeArtifacts")}
        >
          <X size={14} />
        </button>
      </div>

      <RunbookResultsView
        results={results}
        onRevisionRequested={onRevisionRequested}
      />
    </>
  );
}

export default function IncidentArtifactsRail({ isOpen, ...bodyProps }: RailProps) {
  // The results stay on screen for the slide-out, then unmount so a closed rail keeps no result DOM and does no work.
  const [slidOut, setSlidOut] = useState(!isOpen);
  const bodyMounted = isOpen || !slidOut;
  const selection = useRunbookResultsSelection(bodyProps.incidentId);
  useEffect(() => {
    if (isOpen) return undefined;
    const timer = window.setTimeout(() => setSlidOut(true), 300);
    return () => {
      window.clearTimeout(timer);
      setSlidOut(false);
    };
  }, [isOpen]);

  let railTransformClass = "translate-x-full";
  if (isOpen) {
    railTransformClass = "translate-x-0";
  }

  return (
    <aside
      data-tour="incidents-artifacts-rail"
      className={cn(
        "absolute inset-y-0 right-0 z-20 flex w-full max-w-[430px] flex-col border-l border-border bg-background/95 shadow-2xl transition-transform duration-300",
        bodyMounted && "backdrop-blur",
        railTransformClass,
      )}
    >
      {bodyMounted && <IncidentArtifactsRailBody {...bodyProps} selection={selection} />}
    </aside>
  );
}
