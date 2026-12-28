import { CE_QUERY_KEY_PREFIX } from "../services/ceQueryKeyPrefix";
import { useQueries, useQuery, type UseQueryResult } from "@tanstack/react-query";
import { getRunbookResultHistory, useRunbookResultHistory, type StoredRunResult } from "../runbook/executionEvents";
import type { JsonInputObject, JsonObject, JsonValue } from '../json.types'
import { jsonValueSchema } from '@bitsentry-ce/core/shared/json'
import { getLatestStep } from '@bitsentry-ce/core/shared/get-latest-step'
import { useMemo, useState, type ReactNode } from "react";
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
  type LucideIcon,
} from "lucide-react";
import { MarkdownContent } from "../markdown";
import { cn } from "../lib/utils";
import { createNameMarker, markHiddenCharacters } from "../lib/mark-hidden-characters";
import { translateAgentError } from "../lib/translate-agent-error";
import { formatJsonBlockForDisplay } from "../lib/jsonDisplay";
import { StructuredOutputDisplay } from "../runbook/StructuredOutputDisplay";
import { StepOutputTruncationNotice } from "../runbook/StepOutputTruncationNotice";
import { StructuredValue } from "../runbook/StructuredValue";
import { detectRunOutputFormat, parseJsonContainer, type JsonContainer } from "../runbook/runOutputFormat";
import { readableKey } from "../runbook/recordTable";
import { ExecutionErrorBanner } from "../runbook/results/ResultsStates";
import type {
  BitsentryServicePorts,
  RunbookActionType,
  RunbookAuthoringProposalKind,
  RunbookAuthoringProposalReview,
  RunbookExecutionRecord,
  RunbookExecutionStatus,
  RunbookExecutionStepRecord,
  RunbookParameterValues,
} from "../services/contracts";
import { useBitsentryServices } from "../services/context";
import { getDesktopApi } from "../services/desktop-api";
import { loadNamespaces, useTranslation } from "@bitsentry-ce/i18n";
import { LLM_PROVIDER_META } from "../services/llm-provider-meta";
import RunbookProposalArtifact, { RunbookProposalListItem } from "./RunbookProposalArtifact";
import { SELECTED_ARTIFACT_CARD_CLASS } from "./selectedArtifactCard";
import { actionTypeLabel, stepStatusLabel } from "../runbook/stepLabels";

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
  status?: string;
}

interface IncidentArtifactReference {
  key: string;
  resultId: string | null;
  executionId: string | null;
  toolCallId: string;
  runbookId?: string;
  runbookTitle?: string;
  toolState: IncidentArtifactsToolCallState;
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
  toolState: IncidentArtifactsToolCallState;
  startedAt?: string;
  completedAt?: string;
  execution: RunbookExecutionRecord | null;
  latestStep: Pick<RunbookExecutionStepRecord, "order" | "title" | "status"> | null;
  completedStepCount: number;
  stepCount: number;
  hasStoredSummary: boolean;
}

/** How the transcript of the selected run is loading. */
type TranscriptLoad = Pick<UseQueryResult, "error" | "isPending" | "refetch">;

interface LastKnownArtifactContext {
  resultId?: string | null;
  executionId?: string | null;
  runbookId?: string;
  runbookTitle?: string;
}

type TranslationFn = ReturnType<typeof useTranslation>["t"];
type ArtifactStatus = IncidentArtifactEntry["status"];

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const EXECUTION_STATUSES = new Set<string>([
  "queued",
  "pending",
  "running",
  "claim_expired",
  "completed",
  "failed",
  "cancelled",
]);
const MAX_LOADED_DESKTOP_TRANSCRIPTS = 20;
const RUNBOOK_TOOL_NAMES = new Set(["execute_runbook", "continue_diagnosis_runbook", "get_runbook_execution"]);

const ACTION_ICONS: Partial<Record<RunbookActionType, LucideIcon>> = {
  shell: Terminal,
  llm: Bot,
  http: Globe,
  plugin: Puzzle,
  external_source: AlertCircle,
  telemetry_existing_entry: BookOpen,
  data_source_query: Database,
  telemetry_ingest: Loader2,
  diagnosis: ScanSearch,
};

const STATUS_META: Record<
  ArtifactStatus,
  { cls: string; labelKey: string; priority: number; summaryKey?: string; emptyKey?: string }
> = {
  awaiting_approval: {
    cls: "bg-[hsl(var(--warning)/0.12)] text-[hsl(var(--warning-text))]",
    labelKey: "common.results.statusAwaitingApproval",
    priority: 6,
  },
  awaiting_review: {
    cls: "bg-[hsl(var(--warning)/0.12)] text-[hsl(var(--warning-text))]",
    labelKey: "common.results.statusAwaitingReview",
    priority: 6,
  },
  running: {
    cls: "bg-[hsl(var(--warning)/0.12)] text-[hsl(var(--warning-text))]",
    labelKey: "common.incidentArtifactsRail.status.running",
    priority: 5,
    summaryKey: "common.incidentArtifactsRail.summary.running",
    emptyKey: "common.incidentArtifactsRail.emptyState.running",
  },
  queued: {
    cls: "bg-[hsl(var(--info)/0.1)] text-[hsl(var(--info-text))]",
    labelKey: "common.incidentArtifactsRail.status.queued",
    priority: 4,
    summaryKey: "common.incidentArtifactsRail.summary.queued",
    emptyKey: "common.incidentArtifactsRail.emptyState.queued",
  },
  pending: {
    cls: "bg-[hsl(var(--info)/0.1)] text-[hsl(var(--info-text))]",
    labelKey: "common.incidentArtifactsRail.status.pending",
    priority: 4,
    summaryKey: "common.incidentArtifactsRail.summary.queued",
    emptyKey: "common.incidentArtifactsRail.emptyState.queued",
  },
  starting: {
    cls: "bg-[hsl(var(--info)/0.1)] text-[hsl(var(--info-text))]",
    labelKey: "common.incidentArtifactsRail.status.starting",
    priority: 3,
    summaryKey: "common.incidentArtifactsRail.summary.queued",
    emptyKey: "common.incidentArtifactsRail.emptyState.queued",
  },
  failed: {
    cls: "bg-destructive/15 text-destructive",
    labelKey: "common.incidentArtifactsRail.status.failed",
    priority: 2,
    summaryKey: "common.incidentArtifactsRail.summary.failed",
    emptyKey: "common.incidentArtifactsRail.emptyState.failed",
  },
  claim_expired: {
    cls: "bg-[hsl(var(--destructive)/0.1)] text-[hsl(var(--destructive-text))]",
    labelKey: "common.incidentArtifactsRail.status.claimExpired",
    priority: 2,
    summaryKey: "common.incidentArtifactsRail.summary.claimExpired",
    emptyKey: "common.incidentArtifactsRail.emptyState.claimExpired",
  },
  cancelled: {
    cls: "bg-muted text-muted-foreground",
    labelKey: "common.incidentArtifactsRail.status.cancelled",
    priority: 1,
    summaryKey: "common.incidentArtifactsRail.summary.cancelled",
    emptyKey: "common.incidentArtifactsRail.emptyState.cancelled",
  },
  completed: {
    cls: "bg-[hsl(var(--success)/0.1)] text-[hsl(var(--success-text))]",
    labelKey: "common.incidentArtifactsRail.status.completed",
    priority: 0,
    summaryKey: "common.incidentArtifactsRail.summary.completed",
    emptyKey: "common.incidentArtifactsRail.emptyState.completed",
  },
};

const isUuid = (value: string | null | undefined): value is string =>
  typeof value === "string" && UUID_PATTERN.test(value);
const isFinishedStatus = (status: ArtifactStatus): boolean =>
  status === "completed" ||
  status === "failed" ||
  status === "cancelled" ||
  status === "claim_expired";

function safeParseJson(input?: string): JsonValue | null {
  if (input === undefined || input.length === 0) return null;
  try {
    return jsonValueSchema.parse(JSON.parse(input));
  } catch {
    return null;
  }
}

function asRecord(value: unknown): JsonObject | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : null;
}

function getString(record: JsonObject | null, key: string): string | undefined {
  const value = record?.[key];
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function getUuid(record: JsonObject | null, key: string): string | undefined {
  const value = getString(record, key);
  return isUuid(value) ? value : undefined;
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
    typeof record.status === "string" &&
    EXECUTION_STATUSES.has(record.status) &&
    typeof record.startedAt === "string" &&
    Array.isArray(record.steps) &&
    record.steps.every((step) => typeof asRecord(step)?.actionId === "string")
  );
}

function collectRunbookProposalArtifacts(messages: IncidentArtifactsMessage[]): RunbookAuthoringProposalReview[] {
  const proposals = messages.flatMap((message) =>
    (message.toolCalls ?? []).flatMap((toolCall) => {
      if (
        toolCall.state !== "done" ||
        (toolCall.toolName !== "propose_runbook_create" && toolCall.toolName !== "propose_runbook_edit") ||
        typeof toolCall.output !== "string"
      ) return [];
      const parsed = safeParseJson(toolCall.output) as Partial<RunbookAuthoringProposalReview> | null;
      if (
        parsed === null ||
        typeof parsed.proposalId !== "string" ||
        parsed.proposedRunbook === undefined ||
        !Array.isArray(parsed.operationDiffs)
      ) {
        return [];
      }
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
  for (const proposal of proposals) {
    latestByArtifact.set(
      proposal.artifactId,
      Math.max(latestByArtifact.get(proposal.artifactId) ?? 0, proposal.artifactVersion),
    );
  }
  return proposals.map((proposal) => ({
    ...proposal,
    isLatest: proposal.artifactVersion === latestByArtifact.get(proposal.artifactId),
  }));
}

function finalOutput(execution: RunbookExecutionRecord | null): string {
  if (execution === null) return "";
  return (
    [...execution.steps]
      .reverse()
      .find((step) => step.status === "completed" && step.output !== undefined)?.output ?? ""
  );
}

function hasMarkdownStructureLine(text: string): boolean {
  return text.split("\n").some((line) => {
    const value = line.trimStart();
    if (/^#{1,6} /.test(value) || /^[-*+>] /.test(value) || /^\d+\. /.test(value)) return true;
    return value.startsWith("|") && value.lastIndexOf("|") > 0;
  });
}

function hasDelimitedText(value: string, delimiter: string): boolean {
  const first = value.indexOf(delimiter);
  return first >= 0 && value.indexOf(delimiter, first + delimiter.length) > first + delimiter.length;
}

function looksLikeMarkdown(value: string): boolean {
  const text = value.trim();
  if (text.length === 0 || text.startsWith("{") || text.startsWith("[")) return false;
  const labelStart = text.indexOf("[");
  const labelEnd = labelStart >= 0 ? text.indexOf("](", labelStart + 1) : -1;
  const hasLink = labelEnd > labelStart + 1 && text.indexOf(")", labelEnd + 2) > labelEnd + 2;
  return (
    hasMarkdownStructureLine(text) ||
    hasDelimitedText(text, "**") ||
    hasDelimitedText(text, "`") ||
    hasLink ||
    text.includes("```")
  );
}

function OutputContent({ value, emptyMessage, labelPrefix }: { value: string; emptyMessage: string; labelPrefix?: string }) {
  if (!value) return <p className="text-xs italic text-muted-foreground">{emptyMessage}</p>;
  if (looksLikeMarkdown(value)) {
    return (
      <div className="min-w-0 max-w-full overflow-x-hidden rounded-xl border border-border bg-muted/15 p-3">
        <MarkdownContent content={value} markHidden />
      </div>
    );
  }
  const parsed = detectRunOutputFormat(value);
  if (parsed.kind === "json") {
    const lead = parsed.lead.trim();
    return (
      <div className="min-w-0 max-w-full space-y-2 overflow-x-hidden rounded-xl border border-border bg-muted/15 p-3">
        {lead.length > 0 && <p className="whitespace-pre-line text-[13px] leading-5 text-foreground">{markHiddenCharacters(lead)}</p>}
        <StructuredValue value={parsed.value} labelPrefix={labelPrefix} />
      </div>
    );
  }
  return (
    <pre className="min-w-0 max-w-full overflow-x-hidden rounded-xl border border-border bg-muted/15 p-3 text-xs whitespace-pre-wrap break-all text-foreground">
      {markHiddenCharacters(value)}
    </pre>
  );
}

function sameParameterValues(left: unknown, right: RunbookParameterValues | undefined): boolean {
  const leftRecord = asRecord(left);
  if (right === undefined || leftRecord === null) return false;
  const leftEntries = Object.entries(leftRecord);
  return leftEntries.length === Object.keys(right).length && leftEntries.every(([key, value]) => right[key] === value);
}

function stepInputForDisplay(input: JsonValue | undefined, runParameters: RunbookParameterValues | undefined): JsonValue | undefined {
  const record = asRecord(input);
  if (
    record === null ||
    !("parameterValues" in record) ||
    !sameParameterValues(record.parameterValues, runParameters)
  ) {
    return input;
  }
  return Object.fromEntries(Object.entries(record).filter(([key]) => key !== "parameterValues"));
}

function stepOutputPreview(text: string): string {
  const format = detectRunOutputFormat(text);
  return markHiddenCharacters(format.kind === "json" ? format.lead.trim() : text);
}

function ParameterData({ name, value }: { name: string; value: JsonContainer }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const countLabel = Array.isArray(value) ? t("common.structured.items", { count: value.length }) : t("common.structured.fields", { count: Object.keys(value).length });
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
        <span className="shrink-0 text-muted-foreground">{`· ${countLabel}`}</span>
      </button>
      {open && (
        <div className="mt-1.5 max-h-80 overflow-y-auto overscroll-contain border-l border-border pl-3 [scrollbar-width:thin]">
          <StructuredValue value={value} />
        </div>
      )}
    </div>
  );
}

function ExecutionParameters({ values }: { values: RunbookParameterValues | undefined }) {
  const { t } = useTranslation();
  const entries = Object.entries(values ?? {});
  const markName = createNameMarker();
  if (entries.length === 0) {
    return <p className="text-xs italic text-muted-foreground">{t("common.incidentArtifactsRail.empty.params")}</p>;
  }
  return (
    <div className="min-w-0 max-w-full space-y-1.5 overflow-x-hidden rounded-xl border border-border bg-muted/15 p-3">
      {entries.map(([key, raw]) => {
        const name = markName(key);
        const data = parseJsonContainer(raw);
        if (data !== null) return <ParameterData key={key} name={name} value={data} />;
        return (
          <dl key={key} className="flex min-w-0 gap-3 text-[13px] leading-5">
            <dt className="w-28 shrink-0 truncate text-muted-foreground" title={name}>{readableKey(name)}</dt>
            <dd className="m-0 min-w-0 flex-1 text-foreground [overflow-wrap:anywhere]">
              {raw.length > 0 ? markHiddenCharacters(raw) : <span className="text-muted-foreground">{t("common.structured.empty")}</span>}
            </dd>
          </dl>
        );
      })}
    </div>
  );
}

/** The stored runs of an incident: those it started, and those that its chat refers to. */
function filterStoredResultsForIncident(
  storedResults: StoredRunResult[],
  references: IncidentArtifactReference[],
  incidentId?: string | null,
): StoredRunResult[] {
  if (incidentId === undefined || incidentId === null || incidentId.length === 0) return [];
  const referencedIds = new Set(references.flatMap(({ resultId, executionId }) => [resultId, executionId]));
  return storedResults.filter((result) =>
    result.incidentThreadId === incidentId ||
    referencedIds.has(result.id) ||
    (result.executionId !== undefined && referencedIds.has(result.executionId)),
  );
}

function normalizedRunbookTitle(title?: string | null): string | null {
  if (typeof title !== "string") return null;
  const trimmed = title.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : null;
}

function runbookIdentityKey(input: {
  runbookId?: string | null;
  runbookTitle?: string | null;
  executionId?: string | null;
  resultId?: string | null;
  key?: string;
}): string {
  if (input.executionId !== undefined && input.executionId !== null) return `execution:${input.executionId}`;
  if (input.key?.startsWith("tool:")) return input.key;
  if (input.runbookId !== undefined && input.runbookId !== null) return `runbook:${input.runbookId}`;
  const normalizedTitle = normalizedRunbookTitle(input.runbookTitle);
  if (normalizedTitle !== null) return `runbook-title:${normalizedTitle}`;
  if (input.resultId !== undefined && input.resultId !== null) return `result:${input.resultId}`;
  return input.key ?? "artifact:unknown";
}

function timestampScore(value?: string): number {
  if (value === undefined || value.length === 0) return Number.NEGATIVE_INFINITY;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
}

function runbookIdentityMatches(
  reference: Pick<IncidentArtifactReference, "runbookId" | "runbookTitle">,
  result: Pick<StoredRunResult, "runbookId" | "runbookTitle">,
): boolean {
  if (reference.runbookId !== undefined && result.runbookId.length > 0) return reference.runbookId === result.runbookId;
  const referenceTitle = normalizedRunbookTitle(reference.runbookTitle);
  return referenceTitle !== null && referenceTitle === normalizedRunbookTitle(result.runbookTitle);
}

function preferArtifact(current: IncidentArtifactEntry, candidate: IncidentArtifactEntry): IncidentArtifactEntry {
  const currentRanks = [
    timestampScore(current.startedAt),
    STATUS_META[current.status].priority,
    timestampScore(current.completedAt),
    current.order,
  ];
  const candidateRanks = [
    timestampScore(candidate.startedAt),
    STATUS_META[candidate.status].priority,
    timestampScore(candidate.completedAt),
    candidate.order,
  ];
  for (const [index, candidateRank] of candidateRanks.entries()) {
    const currentRank = currentRanks[index] ?? 0;
    if (candidateRank !== currentRank) return candidateRank > currentRank ? candidate : current;
  }
  if (candidate.execution !== null && current.execution === null) return candidate;
  if (candidate.execution === null && current.execution !== null) return current;
  return candidate;
}

function collapseArtifactsByRunbook(artifacts: IncidentArtifactEntry[]): IncidentArtifactEntry[] {
  const collapsed = new Map<string, IncidentArtifactEntry>();
  for (const artifact of artifacts) {
    const identityKey = runbookIdentityKey(artifact);
    const previous = collapsed.get(identityKey);
    collapsed.set(identityKey, previous === undefined ? artifact : preferArtifact(previous, artifact));
  }
  return [...collapsed.values()].sort(
    (left, right) => timestampScore(right.startedAt) - timestampScore(left.startedAt) || right.order - left.order,
  );
}

function stepSelectionKey(step: RunbookExecutionStepRecord): string {
  return `${String(step.order)}:${step.actionId ?? step.type}:${step.title}`;
}

function getStepProviderSummary(step: RunbookExecutionStepRecord): string | null {
  const providerKey =
    getString(asRecord(step.metadata), "providerKey") ??
    getString(asRecord(step.input), "llmProviderKey");
  const providerName = providerKey === undefined ? null : (LLM_PROVIDER_META.get(providerKey)?.displayName ?? null);
  const model = getString(asRecord(step.input), "llmModel") ?? getString(asRecord(step.input), "llmModelTemplate");
  if (providerName !== null && model !== undefined) return `${providerName} • ${model}`;
  return providerName ?? model ?? null;
}

function findStoredResult(
  reference: Pick<IncidentArtifactReference, "key" | "resultId" | "executionId" | "runbookId" | "runbookTitle">,
  storedResults: StoredRunResult[],
): StoredRunResult | null {
  if (reference.resultId) return storedResults.find((result) => result.id === reference.resultId) ?? null;
  if (reference.executionId) {
    return storedResults.find((result) => result.executionId === reference.executionId) ?? null;
  }
  if (reference.key?.startsWith("tool:")) return null;
  const matches = storedResults.filter((result) => runbookIdentityMatches(reference, result));
  return matches.length === 1 ? matches[0] : null;
}

function artifactSummaryText(t: TranslationFn, artifact: IncidentArtifactEntry): string {
  if (artifact.stepCount > 0) {
    return t("common.incidentArtifactsRail.stepsComplete", {
      completed: artifact.completedStepCount,
      total: artifact.stepCount,
    });
  }
  const summaryKey = STATUS_META[artifact.status].summaryKey;
  if (artifact.hasStoredSummary && summaryKey !== undefined) return t(summaryKey);
  return t(
    artifact.executionId ? "common.incidentArtifactsRail.waitingForSteps" : "common.incidentArtifactsRail.waitingToStart",
  );
}

function artifactEmptyStateCopy(t: TranslationFn, artifact: IncidentArtifactEntry): string {
  if (artifact.execution) return "";
  const emptyKey = STATUS_META[artifact.status].emptyKey;
  if (artifact.hasStoredSummary && emptyKey !== undefined) return t(emptyKey);
  return t("common.incidentArtifactsRail.noSnapshotYet");
}

function readArtifactToolCallIdentity(toolCall: IncidentArtifactsToolCall, previousContext: LastKnownArtifactContext) {
  const inputRecord = asRecord(toolCall.input);
  const outputRecord = asRecord(safeParseJson(toolCall.output));
  const snapshot = isRunbookExecutionRecord(outputRecord) ? outputRecord : null;
  const derivedResultId = getUuid(outputRecord, "resultId") ?? getUuid(inputRecord, "resultId");
  const derivedExecutionId =
    getUuid(outputRecord, "executionId") ?? getUuid(inputRecord, "executionId") ?? snapshot?.executionId;
  const derivedRunbookId =
    getString(outputRecord, "runbookId") ?? getString(inputRecord, "runbookId") ?? snapshot?.runbookId;
  const derivedRunbookTitle =
    getString(outputRecord, "runbookTitle") ?? getString(inputRecord, "runbookTitle") ?? snapshot?.runbookTitle;
  const usePrevious = toolCall.toolName === "get_runbook_execution";
  const resultId = derivedResultId ?? (usePrevious ? previousContext.resultId : null) ?? null;
  const executionId = derivedExecutionId ?? (usePrevious ? previousContext.executionId : null) ?? null;
  return {
    snapshot,
    resultId,
    identityExecutionId: executionId ?? snapshot?.executionId ?? null,
    runbookId: derivedRunbookId ?? (usePrevious ? previousContext.runbookId : undefined),
    runbookTitle: derivedRunbookTitle ?? (usePrevious ? previousContext.runbookTitle : undefined),
  };
}

function artifactReferenceKey(
  toolCall: IncidentArtifactsToolCall,
  identity: ReturnType<typeof readArtifactToolCallIdentity>,
): string | null {
  const isLookup = toolCall.toolName === "get_runbook_execution";
  if (isLookup && toolCall.state === "failed") return null;
  const hasIdentity = identity.resultId !== null || identity.identityExecutionId !== null || identity.snapshot !== null;
  if (!hasIdentity && (isLookup || toolCall.state !== "running")) return null;
  if (identity.resultId !== null) return `result:${identity.resultId}`;
  if (identity.identityExecutionId !== null) return `execution:${identity.identityExecutionId}`;
  return `tool:${toolCall.toolCallId}`;
}

function collectArtifactReferences(messages: IncidentArtifactsMessage[]): IncidentArtifactReference[] {
  const refs = new Map<string, IncidentArtifactReference>();
  let order = 0;
  let lastKnownContext: LastKnownArtifactContext = {};

  for (const message of messages) {
    if (message.kind !== "agent") continue;
    for (const toolCall of message.toolCalls ?? []) {
      if (!RUNBOOK_TOOL_NAMES.has(toolCall.toolName)) continue;
      const identity = readArtifactToolCallIdentity(toolCall, lastKnownContext);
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
    (left, right) => timestampScore(right.startedAt) - timestampScore(left.startedAt),
  );

  for (const result of resultsByRecency) {
    const existingValues = [...merged.values()];
    const existingReference = existingValues.find((reference) =>
      reference.resultId !== null ? reference.resultId === result.id : reference.executionId !== null && result.executionId === reference.executionId,
    );
    const adopted = existingReference ?? existingValues
      .filter(
        (reference) =>
          reference.resultId === null &&
          reference.executionId === null &&
          runbookIdentityMatches(reference, result),
      )
      .sort((left, right) => right.order - left.order)[0];
    const key = adopted?.key ?? `result:${result.id}`;
    const previous = adopted ?? merged.get(key);
    const snapshot = previous?.snapshot ?? null;
    const isOutdated = snapshot !== null && !isFinishedStatus(snapshot.status) && isFinishedStatus(result.status);
    merged.set(key, {
      key,
      resultId: result.id,
      executionId: isUuid(result.executionId) ? result.executionId : (previous?.executionId ?? null),
      toolCallId: previous?.toolCallId ?? key,
      runbookId: result.runbookId,
      runbookTitle: result.runbookTitle,
      toolState: previous?.toolState ?? "done",
      snapshot: isOutdated ? null : snapshot,
      order: previous?.order ?? Number.MAX_SAFE_INTEGER,
    });
  }
  return [...merged.values()].sort((left, right) => right.order - left.order);
}

export function countIncidentArtifacts(messages: IncidentArtifactsMessage[], incidentId?: string | null): number {
  const keys = new Set<string>();
  const references = collectArtifactReferences(messages);
  const hasIncidentId = incidentId !== undefined && incidentId !== null && incidentId.length > 0;
  const merged = hasIncidentId ? mergeStoredResultsIntoReferences(references, filterStoredResultsForIncident(getRunbookResultHistory().results, references, incidentId)) : references;
  for (const reference of merged) keys.add(runbookIdentityKey(reference));
  for (const proposal of collectRunbookProposalArtifacts(messages)) keys.add(`proposal:${proposal.artifactId}`);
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
  const isPendingExecution = artifact.status === "running" || artifact.status === "starting";
  const StatusIcon = isPendingExecution ? Loader2 : FileText;
  const meta = STATUS_META[artifact.status];

  return (
    <button
      type="button"
      onClick={onSelect}
      aria-current={isSelected ? "true" : undefined}
      className={cn(
        "w-full rounded-2xl border p-3 text-left transition-colors",
        isSelected ? SELECTED_ARTIFACT_CARD_CLASS : "border-border bg-muted/10 hover:bg-muted/20",
      )}
    >
      <div className="flex items-start gap-3">
        <div className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-xl border border-border/70 bg-background">
          <StatusIcon size={15} className={isPendingExecution ? "text-primary" : "text-muted-foreground"} />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <div className="truncate text-sm font-medium">{markHiddenCharacters(artifact.runbookTitle)}</div>
            <span className={cn("rounded-full px-2 py-0.5 text-xs font-medium", meta.cls)}>{t(meta.labelKey)}</span>
          </div>
          <div className="mt-1 text-xs text-muted-foreground">{artifactSummaryText(t, artifact)}</div>
          {artifact.latestStep !== null && (
            <div className="mt-2 flex items-center gap-2 text-xs text-foreground">
              <ArrowRight size={12} className="text-muted-foreground" />
              <span className="truncate">
                {markHiddenCharacters(artifact.latestStep.title) ||
                  t("common.incidentArtifactsRail.stepNumber", { order: artifact.latestStep.order })}
              </span>
              <span className="text-muted-foreground">{stepStatusLabel(t, artifact.latestStep.status)}</span>
            </div>
          )}
        </div>
      </div>
    </button>
  );
}

function reconcileSelectedStepKey(
  artifact: IncidentArtifactEntry | null,
  selectedStepKey: string | null,
): string | null {
  const execution = artifact?.execution ?? null;
  if (execution === null) return null;
  if (execution.steps.some((step) => stepSelectionKey(step) === selectedStepKey)) return selectedStepKey;
  const preferred = getLatestStep(execution.steps);
  return preferred === undefined ? null : stepSelectionKey(preferred);
}

function MissingTranscript({ artifact, load }: { artifact: IncidentArtifactEntry; load?: TranscriptLoad }) {
  const { t } = useTranslation();
  if (load !== undefined && load.error !== null) {
    return (
      <div className="overflow-hidden rounded-xl">
        <ExecutionErrorBanner error={load.error} onRetry={() => { void load.refetch(); }} />
      </div>
    );
  }
  return (
    <div className="rounded-xl border border-dashed border-border/70 bg-muted/10 px-3 py-4 text-sm text-muted-foreground">
      {load?.isPending === true ? t("common.incidentArtifactsRail.waitingForSteps") : artifactEmptyStateCopy(t, artifact)}
    </div>
  );
}

function ArtifactDetails({ artifact, load }: { artifact: IncidentArtifactEntry | null; load?: TranscriptLoad }) {
  const { t } = useTranslation();
  const [selectedStepKey, setSelectedStepKey] = useState<string | null>(null);
  const [previousArtifact, setPreviousArtifact] = useState<IncidentArtifactEntry | null | undefined>(undefined);
  if (previousArtifact !== artifact) {
    setPreviousArtifact(artifact);
    setSelectedStepKey(reconcileSelectedStepKey(artifact, selectedStepKey));
  }

  const selectedStep =
    artifact?.execution?.steps.find((step) => stepSelectionKey(step) === selectedStepKey) ??
    getLatestStep(artifact?.execution?.steps ?? []) ??
    null;
  const selectedInput = formatJsonBlockForDisplay(
    stepInputForDisplay(selectedStep?.input, artifact?.execution?.parameterValues),
  );
  const selectedOutput = selectedStep === null ? finalOutput(artifact?.execution ?? null) : (selectedStep.output ?? translateAgentError(selectedStep.error ?? "", t));

  if (artifact === null) {
    return (
      <div className="rounded-2xl border border-dashed border-border/70 bg-muted/10 px-6 py-6 text-center text-sm text-muted-foreground">
        {t("common.incidentArtifactsRail.selectARunbookExecutionTo")}
      </div>
    );
  }

  const executionLabel = artifact.executionId === null ? t("common.incidentArtifactsRail.pendingExecution") : t("common.incidentArtifactsRail.executionShortId", { shortId: artifact.executionId.slice(0, 8) });

  return (
    <div className="flex min-w-0 flex-col overflow-hidden rounded-2xl border border-border bg-card">
      <div className="border-b border-border px-4 py-2 text-xs text-muted-foreground">
        {executionLabel}
      </div>

      <div className="px-4 py-4">
        <div className="mb-3 flex items-center justify-between text-xs font-medium uppercase tracking-[0.06em] text-muted-foreground">
          <span>
            {t(
              isFinishedStatus(artifact.status) ? "common.incidentArtifactsRail.steps" : "common.incidentArtifactsRail.liveSteps",
            )}
          </span>
          <span>{artifact.completedStepCount}/{artifact.stepCount || 0}</span>
        </div>

        <div className="space-y-2">
          {artifact.execution?.steps.map((step, stepIndex) => {
            const Icon = ACTION_ICONS[step.type] ?? AlertCircle;
            const position = stepIndex + 1;
            const stepKey = stepSelectionKey(step);
            const isActive = selectedStep !== null && stepSelectionKey(selectedStep) === stepKey;
            const providerSummary = getStepProviderSummary(step);
            const outputPreview = stepOutputPreview(step.output ?? step.error ?? "");

            return (
              <button
                key={stepKey}
                type="button"
                aria-pressed={isActive}
                onClick={() => {
                  setSelectedStepKey(stepKey);
                }}
                className={cn(
                  "w-full rounded-xl border px-3 py-2 text-left transition-colors",
                  isActive ? "border-primary bg-primary/5" : "border-border bg-muted/10 hover:bg-muted/20",
                )}
              >
                <div className="flex items-center gap-2">
                  <span className="text-xs font-mono tabular-nums text-muted-foreground">{position}</span>
                  <Icon size={13} className="text-muted-foreground" />
                  <span className="truncate text-sm font-medium">
                    {markHiddenCharacters(step.title) || t("common.incidentArtifactsRail.stepNumber", { order: position })}
                  </span>
                </div>
                <div className="mt-1 text-xs text-muted-foreground">
                  {actionTypeLabel(t, step.type)} • {stepStatusLabel(t, step.status)}
                </div>
                {providerSummary !== null && (
                  <div className="mt-1 text-xs text-muted-foreground">{markHiddenCharacters(providerSummary)}</div>
                )}
                {step.error !== undefined && step.error.length > 0 && (
                  <div className="mt-2 text-xs text-destructive">{markHiddenCharacters(translateAgentError(step.error, t))}</div>
                )}
                {isActive && (step.error === undefined || step.error.length === 0) && outputPreview.length > 0 && (
                  <div className="mt-2 line-clamp-4 text-xs text-muted-foreground">{outputPreview}</div>
                )}
              </button>
            );
          })}

          {artifact.execution === null && <MissingTranscript artifact={artifact} load={load} />}
        </div>
      </div>

      <div className="min-w-0 overflow-x-hidden border-t border-border px-4 py-4 space-y-3">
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
          <OutputContent value={selectedInput} emptyMessage={t("common.incidentArtifactsRail.empty.input")} labelPrefix="common.stepInput" />
        </div>
        <div className="text-xs font-medium uppercase tracking-[0.06em] text-muted-foreground">
          {t("common.incidentArtifactsRail.output")}
        </div>
        <OutputContent value={selectedOutput} emptyMessage={t("common.incidentArtifactsRail.empty.output")} />
        <StepOutputTruncationNotice step={selectedStep} executionStatus={artifact.execution?.status} />
        <StructuredOutputDisplay metadata={selectedStep?.metadata} structuredOutput={selectedStep?.structuredOutput} />
      </div>
    </div>
  );
}

interface RunbookResultsSummary {
  count: number;
  failedRuns: Array<{ key: string; title: string; completedSteps: number; totalSteps: number }>;
  pendingDrafts: Array<{ proposalId: string; title: string; version: number; kind: RunbookAuthoringProposalKind }>;
}

export function useRunbookResultsSelection(incidentId?: string | null) {
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [selectedProposalId, setSelectedProposalId] = useState<string | null>(null);
  const [showProposalDetails, setShowProposalDetails] = useState(true);
  const [artifactKeys, setArtifactKeys] = useState("");
  const [proposalCount, setProposalCount] = useState(0);
  const [viewingHistory, setViewingHistory] = useState(false);

  const [previousIncidentId, setPreviousIncidentId] = useState(incidentId);
  if (previousIncidentId !== incidentId) {
    setPreviousIncidentId(incidentId);
    setSelectedProposalId(null);
    setShowProposalDetails(false);
    setProposalCount(0);
    setViewingHistory(false);
  }

  return {
    selectedKey, setSelectedKey,
    selectedProposalId, setSelectedProposalId,
    showProposalDetails, setShowProposalDetails,
    artifactKeys, setArtifactKeys, proposalCount, setProposalCount, viewingHistory, setViewingHistory,
  };
}

type RunbookResultsSelection = ReturnType<typeof useRunbookResultsSelection>;

function reconcileRunSelection(artifacts: IncidentArtifactEntry[], loadedExecutionIds: Set<string | null>, { selectedKey, setSelectedKey, artifactKeys, setArtifactKeys }: RunbookResultsSelection) {
  const keys = artifacts.map((artifact) => artifact.key).join("\n");
  if (keys !== artifactKeys) setArtifactKeys(keys);
  const current = artifacts.find((artifact) => artifact.key === selectedKey);
  const isActiveRun = (row: IncidentArtifactEntry) => row.status === "queued" || row.status === "running" || row.status === "pending";
  const isKnown = (row: IncidentArtifactEntry) => row.execution !== null || row.hasStoredSummary || loadedExecutionIds.has(row.executionId);
  const preferred = artifacts.find((row) => isActiveRun(row) && isKnown(row)) ?? artifacts[0];
  if (current === undefined || (keys !== artifactKeys && !isActiveRun(current))) {
    const nextKey = preferred?.key ?? null;
    if (selectedKey !== nextKey) setSelectedKey(nextKey);
  }
}

function reconcileProposalSelection(proposals: RunbookAuthoringProposalReview[], selection: RunbookResultsSelection) {
  const { proposalCount, setProposalCount, viewingHistory, setViewingHistory, showProposalDetails, setShowProposalDetails, selectedProposalId, setSelectedProposalId } = selection;
  const increased = proposals.length > proposalCount;
  if (proposalCount !== proposals.length) setProposalCount(proposals.length);
  if (proposals.length === 0) {
    if (selectedProposalId !== null) setSelectedProposalId(null);
    if (viewingHistory) setViewingHistory(false);
    if (showProposalDetails) setShowProposalDetails(false);
    return;
  }
  if (!increased && !showProposalDetails) return;
  if (!showProposalDetails) setShowProposalDetails(true);
  const selected = proposals.find((proposal) => proposal.proposalId === selectedProposalId);
  if (selected !== undefined && viewingHistory) return;
  const latest = proposals.find((proposal) => proposal.isLatest && (selected === undefined || proposal.artifactId === selected.artifactId)) ?? selected ?? proposals[0];
  if (latest.proposalId !== selectedProposalId) setSelectedProposalId(latest.proposalId);
  if (viewingHistory) setViewingHistory(false);
}

async function loadTranscript(runbooks: BitsentryServicePorts["runbooks"], id: string) {
  try {
    return await runbooks.getExecution(id);
  } catch (error) {
    await loadNamespaces(["runbooks"]).catch(() => undefined);
    throw error;
  }
}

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
  const { results: storedResults, traceMap: storedTraces } = useRunbookResultHistory();
  const {
    selectedKey,
    setSelectedKey,
    selectedProposalId,
    setSelectedProposalId,
    showProposalDetails,
    setShowProposalDetails,
    setViewingHistory,
  } = selection;

  const collectedProposals = useMemo(() => collectRunbookProposalArtifacts(messages), [messages]);
  const proposalKey = collectedProposals.map((proposal) => `${proposal.proposalId}@${String(proposal.artifactVersion)}`).join("|");
  const [keyedProposals, setKeyedProposals] = useState({ key: proposalKey, proposals: collectedProposals });
  if (keyedProposals.key !== proposalKey) setKeyedProposals({ key: proposalKey, proposals: collectedProposals });
  const messageProposals = keyedProposals.key === proposalKey ? keyedProposals.proposals : collectedProposals;

  const proposalsQuery = useQuery({
    queryKey: [CE_QUERY_KEY_PREFIX, "runbook-proposals", incidentId, sessionId, proposalKey],
    staleTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    placeholderData: (previous, previousQuery) => previousQuery?.queryKey[2] === incidentId ? previous : undefined,
    enabled: agent !== undefined && Boolean(incidentId),
    queryFn: () => agent?.listRunbookAuthoringProposals({ sessionId: sessionId ?? undefined, incidentThreadId: incidentId ?? undefined }) ?? Promise.resolve([]),
  });
  const fetchedProposals = useMemo(() => proposalsQuery.data ?? [], [proposalsQuery.data]);
  const proposals = useMemo(
    () => markLatestRunbookProposalArtifacts([
      ...new Map(
        [...messageProposals, ...fetchedProposals].map((proposal) => [proposal.proposalId, proposal]),
      ).values(),
    ]).sort((left, right) => right.artifactVersion - left.artifactVersion),
    [fetchedProposals, messageProposals],
  );
  const refreshProposals = async () => { await proposalsQuery.refetch(); };

  reconcileProposalSelection(proposals, selection);

  const messageReferences = useMemo(() => collectArtifactReferences(messages), [messages]);
  const incidentStoredResults = useMemo(
    () => filterStoredResultsForIncident(storedResults, messageReferences, incidentId),
    [incidentId, messageReferences, storedResults],
  );
  const references = useMemo(
    () => mergeStoredResultsIntoReferences(messageReferences, incidentStoredResults),
    [incidentStoredResults, messageReferences],
  );

  const hasRunList = getDesktopApi() !== undefined;
  // The selection decides only which runs load, never which ones are read. If it changed what a run shows, the run list and the selection could change each other without end.
  const { trackedExecutionIds, loadedExecutionIds } = useMemo(() => {
    const ids = new Set<string>();
    const loadedIds = new Set<string | null>();
    const isSelected = (reference: IncidentArtifactReference) => reference.key === selectedKey;
    for (const reference of [...references.filter(isSelected), ...references]) {
      const storedResult = findStoredResult(reference, incidentStoredResults);
      const isListed = storedResult?.stepCount !== undefined && isFinishedStatus(storedResult.status);
      for (const id of [reference.executionId, storedResult?.executionId]) {
        if (!isUuid(id)) continue;
        ids.add(id);
        if (isListed && !isSelected(reference)) continue;
        if (!hasRunList || loadedIds.size < MAX_LOADED_DESKTOP_TRANSCRIPTS) loadedIds.add(id);
      }
    }
    return { trackedExecutionIds: [...ids], loadedExecutionIds: loadedIds };
  }, [hasRunList, incidentStoredResults, references, selectedKey]);

  const inlineExecutionMap = useMemo(
    () => new Map<string, RunbookExecutionRecord>(
      references
        .filter(
          (reference): reference is IncidentArtifactReference & {
            executionId: string;
            snapshot: RunbookExecutionRecord;
          } => Boolean(reference.executionId && reference.snapshot),
        )
        .map((reference) => [reference.executionId, reference.snapshot]),
    ),
    [references],
  );
  const { executionMap, loads } = useQueries({
    queries: trackedExecutionIds.map((id) => ({
      queryKey: [CE_QUERY_KEY_PREFIX, "rail-runbook-execution", id],
      queryFn: () => loadTranscript(runbooks, id),
      ...(hasRunList && { retry: false }),
      enabled: Boolean(runbooks) && loadedExecutionIds.has(id),
      staleTime: (query: { state: { data?: RunbookExecutionRecord | null } }) => {
        const record = query.state.data;
        if (record !== undefined && record !== null && isFinishedStatus(record.status)) return Number.POSITIVE_INFINITY;
        return 0;
      },
    })),
    combine: (results) => ({
      executionMap: results.flatMap(({ data }, index) => (data ? [[trackedExecutionIds[index], data] as const] : [])),
      loads: results.map(({ error, isPending, refetch }): TranscriptLoad => ({ error, isPending, refetch })),
    }),
  });
  const executionLookup = useMemo(() => {
    const byId = new Map<string, RunbookExecutionRecord>(inlineExecutionMap);
    for (const [id, execution] of executionMap) byId.set(id, execution);
    return byId;
  }, [executionMap, inlineExecutionMap]);

  const storedExecutionsById = useMemo(() => {
    const byId = new Map<string, RunbookExecutionRecord>();
    for (const trace of Object.values(storedTraces)) {
      const execution = trace.execution;
      if (execution !== null && execution !== undefined && !byId.has(execution.executionId)) {
        byId.set(execution.executionId, execution);
      }
    }
    return byId;
  }, [storedTraces]);

  const rawArtifacts = useMemo<IncidentArtifactEntry[]>(
    () =>
      references.map((reference) => {
        const fallbackResult = findStoredResult(reference, incidentStoredResults);
        const resolvedExecutionId = reference.executionId ?? fallbackResult?.executionId ?? null;
        const storedForResult =
          reference.resultId === null ? null : (storedTraces[reference.resultId]?.execution ?? null);
        const lookedUpExecution =
          resolvedExecutionId === null ? null : (executionLookup.get(resolvedExecutionId) ?? null);
        const storedByIdExecution =
          resolvedExecutionId === null ? null : (storedExecutionsById.get(resolvedExecutionId) ?? null);
        const execution = lookedUpExecution ?? reference.snapshot ?? storedForResult ?? storedByIdExecution ?? null;
        let status: ArtifactStatus = resolvedExecutionId === null ? "starting" : "pending";
        if (reference.toolState === "failed") status = "failed";
        if (fallbackResult !== null) status = fallbackResult.status;
        if (execution !== null) status = execution.status;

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
          startedAt: fallbackResult?.startedAt ?? execution?.startedAt,
          completedAt: execution?.completedAt ?? fallbackResult?.completedAt,
          execution,
          latestStep: (execution === null ? fallbackResult?.latestStep : getLatestStep(execution.steps)) ?? null,
          completedStepCount:
            execution?.steps.filter((step) => step.status === "completed").length ?? fallbackResult?.completedStepCount ?? 0,
          stepCount: execution?.steps.length ?? fallbackResult?.stepCount ?? 0,
          hasStoredSummary: fallbackResult !== null,
        };
      }),
    [executionLookup, incidentStoredResults, references, storedExecutionsById, storedTraces, t],
  );

  const artifacts = useMemo(() => collapseArtifactsByRunbook(rawArtifacts), [rawArtifacts]);
  reconcileRunSelection(artifacts, loadedExecutionIds, selection);

  const selectedArtifact = artifacts.find((artifact) => artifact.key === selectedKey) ?? null;
  const selectedLoad: TranscriptLoad | undefined = loads[trackedExecutionIds.indexOf(selectedArtifact?.executionId ?? "")];
  const latestProposals = proposals.filter((proposal) => proposal.isLatest);
  const selectedProposal = proposals.find((proposal) => proposal.proposalId === selectedProposalId) ?? null;

  const selectRun = (key: string) => {
    setSelectedKey(key);
    setSelectedProposalId(null);
    setViewingHistory(false);
    setShowProposalDetails(false);
  };
  const selectDraft = (proposalId: string) => {
    setSelectedProposalId(proposalId);
    setViewingHistory(false);
    setShowProposalDetails(true);
  };
  const selectDraftVersion = (proposalId: string) => {
    const proposal = proposals.find((candidate) => candidate.proposalId === proposalId);
    setSelectedProposalId(proposalId);
    setViewingHistory(proposal?.isLatest === false);
    setShowProposalDetails(true);
  };

  const summary = {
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
  } satisfies RunbookResultsSummary;

  return {
    agent, incidentId, sessionId, artifacts, proposals, latestProposals,
    selectedKey, selectedArtifact, selectedLoad, selectedProposal, showProposalDetails, summary,
    selectRun, selectDraft, selectDraftVersion, refreshProposals,
  };
}
export type RunbookResults = ReturnType<typeof useRunbookResults>;

export function RunbookResultsView({
  results,
  onRevisionRequested,
}: {
  results: RunbookResults;
  onRevisionRequested?: (requestedEdit: string) => void;
}) {
  const { t } = useTranslation();
  const {
    agent, incidentId, sessionId, artifacts, proposals, latestProposals,
    selectedKey, selectedArtifact, selectedLoad, selectedProposal, showProposalDetails,
    selectRun, selectDraft, selectDraftVersion, refreshProposals,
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

  let details: ReactNode;
  if (!showProposalDetails || selectedProposal === null) {
    details = <ArtifactDetails artifact={selectedArtifact} load={selectedLoad} />;
  } else if (agent === undefined) {
    details = (
      <div className="rounded-2xl border border-border p-4 text-sm text-muted-foreground">
        {t("common.incidentArtifactsRail.proposal.actionsUnavailableInClient")}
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

  return (
    <div className="space-y-3">
      <div data-tour="incidents-artifacts-list">{list}</div>
      <div data-tour="incidents-artifacts-detail">{details}</div>
    </div>
  );
}
