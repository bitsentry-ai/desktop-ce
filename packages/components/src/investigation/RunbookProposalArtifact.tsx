import { useActionPermissions, useRunbookPermissions } from "../services/context";
import { useMemo, useState } from "react";
import { AlertCircle, Check, RotateCcw, X } from "lucide-react";
import { useTranslation } from "@bitsentry-ce/i18n";

import type {
  AgentServicePort,
  RunbookActionRecord,
  RunbookAuthoringProposalReview,
} from "../services/contracts";
import { LLM_PROVIDER_META } from "../services/llm-provider-meta";
import { notifyIncidentAttentionChanged } from "../layout/incident-nav-status";
import { SELECTED_ARTIFACT_CARD_CLASS } from "./selectedArtifactCard";
import { savedRunbookNoteKey } from "./saved-runbook-note-key";
import { markHiddenCharacters } from "../lib/mark-hidden-characters";
import { StructuredValue } from "../runbook/StructuredValue";
import { readableKey } from "../runbook/recordTable";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../ui/select";

function messageForError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// Kept outside the component so the React Compiler can compile it: it cannot lower try/finally.
async function runProposalDecision(
  operation: () => Promise<void>,
  onRefresh: () => Promise<void>,
  setBusy: (busy: boolean) => void,
  setError: (message: string) => void,
) {
  setBusy(true);
  setError("");
  try {
    await operation();
    await onRefresh();
  } catch (decisionError) {
    setError(messageForError(decisionError));
  } finally {
    setBusy(false);
    notifyIncidentAttentionChanged();
  }
}

function statusLabel(status: RunbookAuthoringProposalReview["status"]): string {
  return status.replaceAll("_", " ");
}

function RunbookProposalOperation({
  diff,
  checked,
  disabled,
  onToggle,
}: {
  diff: RunbookAuthoringProposalReview["operationDiffs"][number];
  checked: boolean;
  disabled: boolean;
  onToggle: () => void;
}) {
  const { t } = useTranslation();

  const hasChange = hasValue(diff.before) || hasValue(diff.after);
  return (
    <div className="rounded-xl border border-border px-3 py-2">
      <label className="flex gap-2">
        <input
          type="checkbox"
          checked={checked}
          disabled={disabled}
          onChange={onToggle}
          aria-label={t("common.incidentArtifactsRail.proposal.approveOperation", {
            type: diff.type,
          })}
          className="mt-1"
        />
        <span className="min-w-0">
          <span className="block text-sm font-medium">{markHiddenCharacters(diff.rationale)}</span>
          <span className="block text-xs text-muted-foreground">{readableKey(diff.type)}</span>
        </span>
      </label>
      {hasChange && (
        <details open className="mt-2 min-w-0 pl-6">
          <summary className="cursor-pointer text-xs font-medium text-foreground/80 hover:text-foreground">
            {t("common.structured.showChange")}
          </summary>
          <div className="mt-2 space-y-3">
            {hasValue(diff.before) && (
              <ChangeSide label={t("common.structured.before")} value={diff.before} />
            )}
            {hasValue(diff.after) && (
              <ChangeSide label={t("common.structured.after")} value={diff.after} />
            )}
          </div>
        </details>
      )}
    </div>
  );
}

function hasValue(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "object") return Object.keys(value).length > 0;
  return true;
}

function ChangeSide({ label, value }: { label: string; value: unknown }) {
  const { actions = [], ...rest } = value as { actions?: unknown[] };
  return (
    <div className="min-w-0 space-y-1">
      <p className="text-xs font-semibold uppercase tracking-[0.12em] text-muted-foreground">{label}</p>
      <div className="max-h-80 space-y-3 overflow-y-auto rounded-lg border border-border bg-muted/30 px-3 py-2">
        {[rest, ...actions].map((part, index) => <StructuredValue key={index} value={part} />)}
      </div>
    </div>
  );
}

export function RunbookProposalListItem({
  proposal,
  isSelected,
  onSelect,
}: {
  proposal: RunbookAuthoringProposalReview;
  isSelected: boolean;
  onSelect: () => void;
}) {
  const { t } = useTranslation();
  const savedNoteKey = savedRunbookNoteKey(proposal);

  let selectionClass = "border-border bg-background hover:bg-muted/40";
  if (isSelected) selectionClass = SELECTED_ARTIFACT_CARD_CLASS;
  return (
    <button
      type="button"
      onClick={onSelect}
      aria-current={isSelected ? "true" : undefined}
      className={`w-full rounded-2xl border px-3 py-3 text-left transition-colors ${selectionClass}`}
    >
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="truncate text-sm font-semibold text-foreground">
            {markHiddenCharacters(proposal.proposedRunbook.title)}
          </div>
          <div className="mt-1 text-xs text-muted-foreground">
            {t("common.incidentArtifactsRail.proposal.versionSummary", {
              version: proposal.artifactVersion,
            })}
            {proposal.isLatest && t("common.incidentArtifactsRail.proposal.latestSuffix")}
          </div>
          {savedNoteKey !== null && (
            <div className="mt-1 text-xs text-muted-foreground">{t(savedNoteKey)}</div>
          )}
        </div>
        <span className="inline-flex shrink-0 items-center justify-center whitespace-nowrap rounded-full border border-border px-2 py-0.5 text-center text-xs capitalize text-muted-foreground">
          {statusLabel(proposal.status)}
        </span>
      </div>
    </button>
  );
}


const RISK_NOTE_KEYS = new Map<string, string>(Object.entries({
  shell: "common.incidentArtifactsRail.proposal.risk.shell",
  http_write: "common.incidentArtifactsRail.proposal.risk.httpWrite",
  webhook: "common.incidentArtifactsRail.proposal.risk.webhook",
  external_source: "common.incidentArtifactsRail.proposal.risk.externalSource",
  secret_consuming: "common.incidentArtifactsRail.proposal.risk.secretConsuming",
  raw: "common.incidentArtifactsRail.proposal.risk.raw",
  unsupported: "common.incidentArtifactsRail.proposal.risk.unsupported",
} satisfies Record<string, string>));

/** What a risk label means for the reviewer, in a sentence; a label this build doesn't know reads as words. */
function riskNote(risk: string, t: ReturnType<typeof useTranslation>["t"]): string {
  const key = RISK_NOTE_KEYS.get(risk);
  return key === undefined ? t("common.incidentArtifactsRail.proposal.risks", { risks: readableKey(risk) }) : t(key);
}

/** Where every AI step in "after" (one step, or the whole draft) sends its data; the "local_ai" label covers all providers. */
function aiStepNotes(after: unknown, t: ReturnType<typeof useTranslation>["t"]): string[] {
  const change = after as (Partial<RunbookActionRecord> & { actions?: Partial<RunbookActionRecord>[] }) | null;
  return (change?.actions ?? [change]).flatMap((step) => {
    if (step?.type !== "llm") return [];
    const provider = step.llmProviderKey;
    if (provider === undefined) return [t("common.incidentArtifactsRail.proposal.risk.defaultAi")];
    if (provider === "openai_compatible") return [t("common.incidentArtifactsRail.proposal.risk.openAiCompatible")];
    return [t("common.incidentArtifactsRail.proposal.risk.remoteAi", { provider: LLM_PROVIDER_META.get(provider)?.displayName ?? provider })];
  });
}

export default function RunbookProposalArtifact({
  agent,
  incidentId,
  sessionId,
  proposals,
  selectedProposal,
  onSelect,
  onRefresh,
  onRevisionRequested,
}: {
  agent: AgentServicePort;
  incidentId: string;
  sessionId?: string;
  proposals: RunbookAuthoringProposalReview[];
  selectedProposal: RunbookAuthoringProposalReview;
  onSelect: (proposalId: string) => void;
  onRefresh: () => Promise<void>;
  onRevisionRequested?: (requestedEdit: string) => void;
}) {
  const { t } = useTranslation();
  const { canOperate, operatorTitle } = useActionPermissions();
  const runbookPermissions = useRunbookPermissions();
  // The rail keys this component by proposal id, so state resets only when another proposal is selected.
  // A refresh that returns the same proposal as a new object (the end of every turn) keeps the draft.
  const [selectedOperationIds, setSelectedOperationIds] = useState<string[]>(
    () => selectedProposal.operationDiffs.map((diff) => diff.operationId),
  );
  const [revisionDraft, setRevisionDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const history = useMemo(
    () => proposals
      .filter((proposal) => proposal.artifactId === selectedProposal.artifactId)
      .sort((left, right) => right.artifactVersion - left.artifactVersion),
    [proposals, selectedProposal.artifactId],
  );

  const runDecision = (operation: () => Promise<void>) =>
    runProposalDecision(operation, onRefresh, setBusy, setError);

  const { proposedRunbook, validation } = markHiddenCharacters(selectedProposal);
  const selectedNoteKey = savedRunbookNoteKey(selectedProposal);
  const canDecide =
    selectedProposal.isLatest &&
    selectedProposal.status === "pending_approval";
  const supportsOperationApproval =
    selectedProposal.supportsOperationApproval ??
    (selectedProposal.kind === "edit_existing_runbook" ||
      selectedProposal.parentProposalId !== undefined);
  const toggleOperation = (operationId: string) => {
    setSelectedOperationIds((current) => {
      if (current.includes(operationId)) {
        return current.filter((id) => id !== operationId);
      }
      return [...current, operationId];
    });
  };
  const riskNotes = [
    ...new Set([
      ...selectedProposal.operationDiffs.flatMap((diff) =>
        diff.riskLabels.flatMap((risk) => (risk === "local_ai" ? aiStepNotes(diff.after, t) : [riskNote(risk, t)]))),
      ...selectedProposal.proposedRunbook.actions.flatMap((action) => (action.raw === true ? [riskNote("raw", t)] : [])),
    ]),
  ];

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden rounded-2xl border border-border bg-background">
      <div className="flex items-center gap-2 border-b border-border px-4 py-3">
        <Select
          value={selectedProposal.proposalId}
          onValueChange={onSelect}
        >
          <SelectTrigger
            aria-label={t("common.incidentArtifactsRail.proposal.artifactVersion")}
            className="h-8 w-auto max-w-full shrink-0 rounded-lg border-border bg-muted/30 px-2 py-1 text-xs font-medium"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {history.map((proposal) => (
              <SelectItem key={proposal.proposalId} value={proposal.proposalId}>
                {t("common.incidentArtifactsRail.proposal.versionOption", {
                  version: proposal.artifactVersion,
                })}
                {proposal.isLatest && t("common.incidentArtifactsRail.proposal.latestSuffix")}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <div className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
          {selectedProposal.kind === "create_new_runbook" && t("common.incidentArtifactsRail.proposal.newRunbook")}
          {selectedProposal.kind !== "create_new_runbook" && t("common.incidentArtifactsRail.proposal.runbookUpdate")}
        </div>
        {!selectedProposal.isLatest && (
          <button
            type="button"
            title={!runbookPermissions.canPropose ? runbookPermissions.proposeTitle : operatorTitle}
            disabled={!canOperate || !runbookPermissions.canPropose || busy}
            onClick={() => void runDecision(async () => {
              const result = await agent.restoreRunbookAuthoringProposal({
                sessionId,
                incidentThreadId: incidentId,
                proposalId: selectedProposal.proposalId,
              });
              onSelect(result.proposal.proposalId);
            })}
            className="inline-flex items-center gap-1 rounded-lg border border-border px-2 py-1 text-xs hover:bg-muted disabled:opacity-50"
          >
            <RotateCcw size={12} />
            {t("common.incidentArtifactsRail.proposal.restore")}
          </button>
        )}
      </div>

      <div className="min-h-0 min-w-0 flex-1 space-y-5 overflow-y-auto px-4 py-4">
        <div>
          <div className="text-lg font-semibold text-foreground">
            {proposedRunbook.title}
          </div>
          <p className="mt-1 text-sm text-muted-foreground">
            {proposedRunbook.description ||
              t("common.incidentArtifactsRail.proposal.noDescription")}
          </p>
          {selectedNoteKey !== null && (
            <p className="mt-2 text-sm text-muted-foreground">{t(selectedNoteKey)}</p>
          )}
        </div>

        <div>
          <div className="mb-2 text-xs font-semibold uppercase tracking-[0.16em] text-muted-foreground">
            {t("common.incidentArtifactsRail.proposal.steps")}
          </div>
          <div className="space-y-2">
            {proposedRunbook.actions.map((action, index) => (
              <div key={action.id} className="rounded-xl border border-border px-3 py-2">
                <div className="text-xs text-muted-foreground">{index + 1} · {readableKey(action.type)}</div>
                <div className="mt-0.5 text-sm font-medium">{action.title}</div>
              </div>
            ))}
          </div>
        </div>

        <div>
          <div className="mb-2 text-xs font-semibold uppercase tracking-[0.16em] text-muted-foreground">
            {t("common.incidentArtifactsRail.proposal.proposedChanges")}
          </div>
          <div className="space-y-2">
            {selectedProposal.operationDiffs.map((diff) => (
              <RunbookProposalOperation
                key={diff.operationId}
                diff={diff}
                checked={selectedOperationIds.includes(diff.operationId)}
                disabled={!canDecide || !supportsOperationApproval}
                onToggle={() => toggleOperation(diff.operationId)}
              />
            ))}
          </div>
        </div>

        {(riskNotes.length > 0 ||
          !validation.valid ||
          validation.warnings.length > 0) && (
          <div className="rounded-xl border border-border bg-muted/40 px-3 py-2 text-xs">
            <div className="flex items-center gap-1.5 font-medium text-foreground">
              <AlertCircle size={13} className="text-muted-foreground" aria-hidden="true" />
              {t("common.incidentArtifactsRail.proposal.reviewNotes")}
            </div>
            {riskNotes.map((note) => (
              <div key={note} className="mt-1">{note}</div>
            ))}
            {validation.errors.map((validationError) => (
              <div key={validationError} className="mt-1">{validationError}</div>
            ))}
            {validation.warnings.map((warning) => (
              <div key={warning} className="mt-1">{warning}</div>
            ))}
          </div>
        )}

        {canDecide && (
          <div className="space-y-2 border-t border-border pt-4">
            <textarea
              value={revisionDraft}
              onChange={(event) => setRevisionDraft(event.target.value)}
              placeholder={t(
                "common.incidentArtifactsRail.proposal.revisionPlaceholder",
              )}
              className="min-h-20 w-full resize-y rounded-xl border border-border bg-background px-3 py-2 text-sm"
            />
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                title={!runbookPermissions.canWrite ? runbookPermissions.writeTitle : operatorTitle}
                disabled={!canOperate || !runbookPermissions.canWrite || busy || (supportsOperationApproval && selectedOperationIds.length === 0)}
                onClick={() => void runDecision(async () => {
                  let approvedOperationIds: string[] | undefined;
                  if (supportsOperationApproval) approvedOperationIds = selectedOperationIds;
                  await agent.approveRunbookAuthoringProposal({
                    sessionId,
                    incidentThreadId: incidentId,
                    proposalId: selectedProposal.proposalId,
                    approvedOperationIds,
                  });
                })}
                className="inline-flex items-center gap-1 rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
              >
                <Check size={13} />
                {t("common.incidentArtifactsRail.proposal.approve")}
              </button>
              <button
                type="button"
                title={!runbookPermissions.canPropose ? runbookPermissions.proposeTitle : operatorTitle}
                disabled={!canOperate || !runbookPermissions.canPropose || busy || revisionDraft.trim().length === 0}
                onClick={() => void runDecision(async () => {
                  const requestedEdit = revisionDraft.trim();
                  await agent.requestRunbookAuthoringRevision({
                    sessionId,
                    incidentThreadId: incidentId,
                    proposalId: selectedProposal.proposalId,
                    requestedEdit,
                  });
                  onRevisionRequested?.(
                    `Revise runbook artifact ${selectedProposal.artifactId} from proposal ${selectedProposal.proposalId}: ${requestedEdit}. Use parentProposalId ${selectedProposal.proposalId} for the next proposal.`,
                  );
                })}
                className="rounded-lg border border-border px-3 py-1.5 text-xs font-medium hover:bg-muted disabled:opacity-50"
              >
                {t("common.incidentArtifactsRail.proposal.reviseInChat")}
              </button>
              <button
                type="button"
                title={!runbookPermissions.canPropose ? runbookPermissions.proposeTitle : operatorTitle}
                disabled={!canOperate || !runbookPermissions.canPropose || busy}
                onClick={() => void runDecision(async () => {
                  await agent.rejectRunbookAuthoringProposal({
                    sessionId,
                    incidentThreadId: incidentId,
                    proposalId: selectedProposal.proposalId,
                    reason: "Rejected from the runbook artifact sidebar.",
                  });
                })}
                className="inline-flex items-center gap-1 rounded-lg border border-destructive/30 px-3 py-1.5 text-xs font-medium text-destructive hover:bg-destructive/5 disabled:opacity-50"
              >
                <X size={13} />
                {t("common.incidentArtifactsRail.proposal.reject")}
              </button>
            </div>
          </div>
        )}

        {error.length > 0 && <div className="text-xs text-destructive">{markHiddenCharacters(error)}</div>}
      </div>
    </div>
  );
}
