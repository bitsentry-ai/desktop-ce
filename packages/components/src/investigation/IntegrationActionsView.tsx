import type { JsonObject } from '../json.types'
import { useActionPermissions } from "../services/context";
import { useMemo, useState, type ReactNode } from "react";
import { AlertCircle, FileText, Ticket } from "lucide-react";
import { EmptyState } from "../ui/empty-state";
import { getCurrentLocale, useTranslation } from "@bitsentry-ce/i18n";
import { customerReportMarker } from "@bitsentry-ce/core/features/plugins";
import { createNameMarker, markHiddenCharacters } from "../lib/mark-hidden-characters";
import type { IntegrationOperationWithPolicy as IntegrationOperation } from "../services/contracts";
import { Input } from "../ui/input";
import { CustomerReportInternalBadge } from "../chat/CustomerReportPanel";
import { formatCustomerReportReceivedAt } from "../chat/ChatBubble";
import { cn } from "../lib/utils";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { useNow } from "../hooks/useNow";
import { relativeTime } from "./relative-time";
import { SELECTED_ARTIFACT_CARD_CLASS } from "./selectedArtifactCard";
import { StructuredValue } from "../runbook/StructuredValue";
export interface IntegrationOperationsPort {
  currentUserId?: number;
  renew?(threadId: string, id: string): Promise<void>;
  reconcile?(threadId: string, id: string, applied: boolean, confirmed: boolean, externalId?: string): Promise<void>;
  list(threadId: string): Promise<IntegrationOperation[]>;
  approve(threadId: string, id: string, closeRequested: boolean, approvalReference?: string): Promise<void>;
  cancel(threadId: string, id: string): Promise<void>;
}
type StatusVariant = "warning" | "info" | "success" | "destructive" | "secondary";
const STATUS_VARIANTS: Record<IntegrationOperation["status"], StatusVariant> = {
  proposed: "warning", executing: "info", succeeded: "success", failed: "destructive", uncertain: "warning", cancelled: "secondary", reconciled: "secondary",
};
const MAX_REFUSAL_LENGTH = 300;
/** What the remote system refused for, set when a write definitely did not apply. An unknown outcome never gets one. */
const REFUSAL_KEYS = new Map<string, string>(Object.entries({
  credentials_rejected: "incidents.integrationRecovery.credentials",
  stale_resource: "incidents.integrationRecovery.stale",
  remote_rejected: "incidents.integrationRecovery.rejected",
  refused_before_write: "incidents.integrationRecovery.refusedBeforeWrite",
} satisfies Record<string, string>));
/** The remote system's own words for refusing before it wrote anything, such as a person it could not find. */
function refusedBeforeWriteReason(row: IntegrationOperation): string | undefined {
  if (row.message !== "refused_before_write" || typeof row.result !== "object" || row.result === null || !("message" in row.result)) return undefined;
  const { message } = row.result;
  return typeof message === "string" && message.trim() !== "" ? message.trim().slice(0, MAX_REFUSAL_LENGTH) : undefined;
}
const ITOP_FACT_KEYS = ["class", "id", "stimulus"] as const;
const display = (value: unknown) => typeof value === "string" ? value : JSON.stringify(markHiddenCharacters(value));
type Translate = ReturnType<typeof useTranslation>["t"];

interface Change { key: string; value: string }
/** Readable view of what the request changes; the raw input stays available under technical details. */
export function summarizeOperation(row: IntegrationOperation) {
  const listedFields = typeof row.input.fields === "object" && row.input.fields !== null && !Array.isArray(row.input.fields);
  const fields = listedFields ? row.input.fields as JsonObject : {};
  // `class`, `id` and `stimulus` only mean a ticket, ticket ID and transition for iTop; other plugins list them like any input.
  const factKeys: readonly string[] = row.pluginId === "itop" ? ITOP_FACT_KEYS : [];
  const hiddenKeys = new Set(["outputFields", ...(listedFields ? ["fields"] : []), ...factKeys]);
  // The customer report entry is shown in its own section; its raw text stays under technical details.
  const marker = row.customerReport === undefined ? undefined : customerReportMarker(row.customerReport.id);
  const isReportEntry = (value: unknown) => marker !== undefined && typeof value === "object" && value !== null && JSON.stringify(value).includes(marker);
  const changes: Change[] = [
    ...Object.entries(fields).filter(([, value]) => !isReportEntry(value)).map(([key, value]) => ({ key, value: display(value) })),
    ...Object.entries(row.input).filter(([key]) => !hiddenKeys.has(key)).map(([key, value]) => ({ key, value: display(value) })),
  ];
  const facts = factKeys.filter((key) => row.input[key] !== undefined).map((key) => ({ key, value: display(row.input[key]) }));
  return { changes, facts };
}
/** Newest first, so the request that just arrived is at the top of the list. */
export function orderOperations(rows: IntegrationOperation[]) { return [...rows].sort((a, b) => b.createdAt.localeCompare(a.createdAt)); }
/** What deserves attention first: a request awaiting approval, then an uncertain outcome, then the newest. */
export function preferredOperation(rows: IntegrationOperation[]): IntegrationOperation | null {
  return rows.find((row) => row.status === "proposed") ?? rows.find((row) => row.status === "uncertain") ?? rows[0] ?? null;
}
export function operationLabel(row: IntegrationOperation, t: Translate) { return row.ticketOperation === undefined ? markHiddenCharacters(row.actionId) : t(`incidents.integrationWrites.operation.${row.ticketOperation}`); }

function CustomerReportSource({ report }: { report: NonNullable<IntegrationOperation["customerReport"]> }) {
  const { t, i18n } = useTranslation();
  return <section aria-label={t("incidents.integrationWrites.customerReport.title")} className="rounded-md border border-border bg-muted/30 px-3 py-2.5">
    <div className="mb-1.5 flex flex-wrap items-center gap-2">
      <h4 className="whitespace-nowrap text-xs font-medium uppercase tracking-wide text-muted-foreground">{t("incidents.integrationWrites.customerReport.title")}</h4>
      <CustomerReportInternalBadge label={t("incidents.integrationWrites.customerReport.internalOnly")} />
    </div>
    <dl className="grid grid-cols-2 gap-2">
      <Fact label={t("incidents.integrationWrites.customerReport.channel")}>{t(`common.incidents.customerReport.channels.${report.channel}`)}</Fact>
      <Fact label={t("incidents.integrationWrites.customerReport.sender")}>{report.sender ?? t("incidents.integrationWrites.customerReport.notProvided")}</Fact>
      <div className="col-span-2"><Fact label={t("incidents.integrationWrites.customerReport.received")}>{formatCustomerReportReceivedAt(report, i18n?.language) ?? t("incidents.integrationWrites.customerReport.notProvided")}</Fact></div>
      {report.subject !== undefined && report.subject !== null && <div className="col-span-2"><Fact label={t("incidents.integrationWrites.customerReport.subject")}>{report.subject}</Fact></div>}
      <div className="col-span-2"><Fact label={t("incidents.integrationWrites.customerReport.submittedBy")}>{report.submittedBy}</Fact></div>
    </dl>
    <p className="mt-2 flex items-center gap-1 text-xs font-medium text-foreground"><AlertCircle size={11} aria-hidden="true" />{t("incidents.integrationWrites.customerReport.unverified")}</p>
  </section>;
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return <div className="min-w-0"><dt className="text-xs text-muted-foreground">{label}</dt><dd className="break-all text-sm">{children}</dd></div>;
}
export function StatusBadges({ row }: { row: IntegrationOperation }) {
  const { t } = useTranslation();
  return <>
    <Badge variant={STATUS_VARIANTS[row.status]} className="shrink-0">{t(`incidents.integrationWrites.${row.status}`)}</Badge>
    {row.publicUpdate && <Badge variant="warning" className="shrink-0">{t("incidents.integrationRail.publicBadge")}</Badge>}
  </>;
}

function OperationListItem({ row, isSelected, onSelect }: { row: IntegrationOperation; isSelected: boolean; onSelect: () => void }) {
  const { t } = useTranslation();
  const now = useNow();
  const Icon = row.ticketOperation === undefined ? FileText : Ticket;
  return <button type="button" aria-pressed={isSelected} onClick={onSelect}
    className={cn("w-full p-3 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring", isSelected ? SELECTED_ARTIFACT_CARD_CLASS : "rounded-lg hover:bg-muted/40")}>
    <div className="flex items-start gap-3">
      <div className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-xl border border-border/70 bg-background"><Icon size={15} className="text-muted-foreground" aria-hidden="true" /></div>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="truncate text-sm font-medium">{operationLabel(row, t)}</span>
          <StatusBadges row={row} />
        </div>
        <div className="mt-1 truncate text-xs text-muted-foreground">
          {markHiddenCharacters(row.connectionName)} · <time dateTime={row.updatedAt} title={new Date(row.updatedAt).toLocaleString(getCurrentLocale())}>{relativeTime(row.updatedAt, now)}</time>
        </div>
      </div>
    </div>
  </button>;
}

interface OperationBodyProps {
  row: IntegrationOperation; disabled: boolean; busy: boolean; refusal: string | undefined; closeRequested: boolean;
  onCloseRequestedChange(value: boolean): void; onApprove(approvalReference?: string): void; onReject(): void; service: IntegrationOperationsPort; onRefresh(): Promise<void>;
}
const RAIL_BODY_CLASS = "min-h-0 min-w-0 flex-1 space-y-3 overflow-y-auto overflow-x-hidden px-4 py-4";

/** The exact proposal with its approval and recovery controls. `className` frames it: the rail scrolls it, a card in the Artifacts panel does not. */
export function OperationBody({ row: stored, disabled, busy, refusal, closeRequested, onCloseRequestedChange, onApprove, onReject, service, onRefresh, className = RAIL_BODY_CLASS }: OperationBodyProps & { className?: string }) {
  const { t } = useTranslation();
  const { canOperate, operatorTitle } = useActionPermissions();
  const row = markHiddenCharacters(stored);
  const { changes } = summarizeOperation(stored);
  const { facts } = summarizeOperation(row);
  const markName = createNameMarker();
  const awaiting = row.status === "proposed";
  const remoteReason = refusedBeforeWriteReason(stored);
  const [reference, setReference] = useState("");
  const trimmedReference = reference.trim();
  const restricted = row.requiredApproval?.mode === "restricted";
  const policyDenied = row.requiredApproval?.mode === "deny";
  const eligible = service.currentUserId === undefined || row.requiredApproval?.approverUserIds.includes(service.currentUserId);
  const approvalBlocked = policyDenied || (restricted && (!eligible || trimmedReference.length < 3 || trimmedReference.length > 200));
  return <div className={className}>
    {row.publicUpdate && <p role="note" className="rounded-md border border-border bg-muted/40 px-3 py-2 text-sm font-medium text-foreground">{t("incidents.integrationWrites.public")}</p>}
    <dl className="grid grid-cols-1 gap-3">
      <Fact label={t("incidents.integrationWrites.target")}>{row.target}</Fact>
      <Fact label={t("incidents.integrationWrites.action")}><code className="text-xs">{row.actionId}</code></Fact>
      {facts.map((fact) => <Fact key={fact.key} label={t(`incidents.integrationWrites.fact.${fact.key}`)}>{fact.value}</Fact>)}
    </dl>
    {row.customerReport !== undefined && <CustomerReportSource report={row.customerReport} />}
    <div>
      <h4 className="mb-1 text-xs font-medium uppercase tracking-wide text-muted-foreground">{t("incidents.integrationWrites.changes")}</h4>
      {changes.length === 0 && <p className="text-sm text-muted-foreground">{t("incidents.integrationWrites.noChanges")}</p>}
      {changes.length > 0 && <ul className="divide-y divide-border rounded-md border border-border">
          {changes.map((change, index) => <li key={index} className="px-3 py-2 text-sm">
            <code className="block break-all text-xs text-muted-foreground">{markName(change.key)}</code>
            <span className="mt-0.5 block whitespace-pre-wrap break-words">{markHiddenCharacters(change.value)}</span>
          </li>)}
        </ul>}
    </div>
    {row.status === "failed" && stored.message !== undefined && REFUSAL_KEYS.get(stored.message) !== undefined && <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">{t(REFUSAL_KEYS.get(stored.message) ?? "")}
      {remoteReason !== undefined && <span className="mt-1 block break-words">{markHiddenCharacters(remoteReason)}</span>}
    </p>}
    {(row.status === "uncertain" || row.status === "executing") && <p className="text-sm text-muted-foreground">{row.message ?? t("incidents.integrationWrites.inspect")}</p>}
    <details className="text-xs">
      <summary className="cursor-pointer text-muted-foreground">{t("incidents.integrationWrites.details")}</summary>
      <p className="mt-2 font-medium">{t("incidents.integrationWrites.request")}</p>
      <div className="max-h-48 overflow-auto rounded-md bg-muted p-2"><StructuredValue value={stored.input} /></div>
      {row.result !== undefined && <>
        <p className="mt-2 font-medium">{t("incidents.integrationWrites.result")}</p>
        <div className="max-h-48 overflow-auto rounded-md bg-muted p-2"><StructuredValue value={stored.result} /></div>
      </>}
    </details>
    {awaiting && refusal !== undefined && <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">{markHiddenCharacters(refusal)}</p>}
    {awaiting && policyDenied && <p role="alert" className="text-sm text-destructive">{t("incidents.integrationWrites.policyDenied")}</p>}
    {awaiting && restricted && <div className="space-y-2">
      <p className="text-sm text-muted-foreground">{t("incidents.integrationWrites.restricted")}</p>
      <label className="block text-sm">{t("incidents.integrationWrites.approvalReference")}
        <Input value={reference} disabled={disabled || busy} onChange={(event) => { setReference(event.target.value); }} />
      </label>
    </div>}
    {awaiting && <div className="flex flex-wrap items-center gap-2 border-t border-border pt-3">
      {row.requiresCloseRequest && <label className="mr-auto flex items-center gap-2 text-sm"><input type="checkbox" className="accent-primary" checked={closeRequested} disabled={disabled || busy} onChange={(event) => { onCloseRequestedChange(event.target.checked); }} /> {t("incidents.integrationWrites.closeRequest")}</label>}
      <Button size="sm" title={operatorTitle} disabled={!canOperate || disabled || busy || approvalBlocked || (row.requiresCloseRequest && !closeRequested)} onClick={() => { onApprove(restricted ? trimmedReference : undefined); }}>{t("incidents.integrationWrites.approve")}</Button>
      <Button size="sm" variant="outline" title={operatorTitle} disabled={!canOperate || disabled || busy} onClick={onReject}>{t("incidents.integrationWrites.cancel")}</Button>
    </div>}
    <OperationRecoveryControls row={stored} service={service} disabled={disabled || busy} onRefresh={onRefresh} />
  </div>;
}

function OperationDetails(props: OperationBodyProps) {
  const { t } = useTranslation();
  const { row } = props;
  return <section aria-label={operationLabel(row, t)} className="flex h-full min-w-0 flex-col overflow-hidden rounded-2xl border border-border bg-card">
    <div className="border-b border-border px-4 py-3">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-sm font-semibold">{operationLabel(row, t)}</h3>
        <StatusBadges row={row} />
      </div>
      <p className="mt-1 truncate text-xs text-muted-foreground">{markHiddenCharacters(row.connectionName)}</p>
    </div>
    <OperationBody {...props} />
  </section>;
}

export interface OperationDecisions {
  busy: boolean;
  /** An approval or rejection failed without a reason the engineer can act on. */
  failed: boolean;
  closeRequested(id: string): boolean;
  setCloseRequested(id: string, value: boolean): void;
  /** What the remote system refused for. It stays with its operation across list refreshes. */
  refusal(id: string): string | undefined;
  decide(row: IntegrationOperation, approve: boolean, approvalReference?: string): Promise<void>;
}

/** Approve and reject for the operations of one incident, shared by every list that shows them. A client without ticket actions has nothing to decide. */
export function useOperationDecisions({ threadId, service, onRefresh }: {
  threadId: string; service: IntegrationOperationsPort | undefined; onRefresh(): Promise<void>;
}): OperationDecisions {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [closeRequests, setCloseRequests] = useState<Record<string, boolean>>({});
  const [refusals, setRefusals] = useState<Record<string, string>>({});
  async function decide(row: IntegrationOperation, approve: boolean, approvalReference?: string) {
    if (service === undefined) return;
    setBusy(true); setFailed(false);
    setRefusals((old) => Object.fromEntries(Object.entries(old).filter(([id]) => id !== row.id)));
    try {
      if (approve) await service.approve(threadId, row.id, closeRequests[row.id] === true, approvalReference);
      else await service.cancel(threadId, row.id);
      await onRefresh();
    } catch (caught) {
      // A refusal explains why nothing was written. It belongs to its operation and must outlive the list refresh.
      const reason = caught instanceof Error ? caught.message.trim().slice(0, MAX_REFUSAL_LENGTH) : "";
      if (reason === "") setFailed(true);
      else setRefusals((old) => ({ ...old, [row.id]: reason }));
    } finally { setBusy(false); }
  }
  return {
    busy, failed, decide,
    closeRequested: (id) => closeRequests[id] === true,
    setCloseRequested: (id, value) => { setCloseRequests((old) => ({ ...old, [id]: value })); },
    refusal: (id) => refusals[id],
  };
}

/**
 * The Ticket actions view of the integrations rail: one summary per operation, and the full proposal of the selected
 * one with its approval and recovery controls. A request that just arrived is selected; otherwise the selection is kept.
 */
export function IntegrationActionsView({ threadId, rows, failed, disabled, service, onRefresh }: {
  threadId: string; rows: IntegrationOperation[]; failed: boolean; disabled: boolean; service: IntegrationOperationsPort; onRefresh(): Promise<void>;
}) {
  const { t } = useTranslation();
  const ordered = useMemo(() => orderOperations(rows), [rows]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const decisions = useOperationDecisions({ threadId, service, onRefresh });
  const [knownIds, setKnownIds] = useState<ReadonlySet<string>>(() => new Set());
  const arrived = ordered.filter((row) => !knownIds.has(row.id));
  if (arrived.length > 0) {
    setKnownIds(new Set([...knownIds, ...arrived.map((row) => row.id)]));
    const awaiting = arrived.find((row) => row.status === "proposed");
    if (awaiting !== undefined) setSelectedId(awaiting.id);
  }
  if (arrived.every((row) => row.status !== "proposed") && !ordered.some((row) => row.id === selectedId)) {
    const preferredId = preferredOperation(ordered)?.id ?? null;
    if (selectedId !== preferredId) setSelectedId(preferredId);
  }
  const selected = ordered.find((row) => row.id === selectedId) ?? null;
  return <div className="flex min-h-0 flex-1 flex-col">
    {(failed || decisions.failed) && <p role="alert" className="mx-4 mt-4 shrink-0 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">{t("incidents.integrationWrites.error")}</p>}
    <div className="max-h-[min(40vh,18rem)] shrink-0 overflow-y-auto px-4 py-4">
      <div className="space-y-2">
        {ordered.map((row) => <OperationListItem key={row.id} row={row} isSelected={row.id === selectedId} onSelect={() => { setSelectedId(row.id); }} />)}
        {ordered.length === 0 && !failed && <EmptyState icon={Ticket} title={t("incidents.integrationRail.noActions")} className="py-8" />}
      </div>
    </div>
    <div className="min-h-0 flex-1 px-4 pb-4">
      {selected !== null && <OperationDetails key={selected.id} row={selected} disabled={disabled} busy={decisions.busy} refusal={decisions.refusal(selected.id)} closeRequested={decisions.closeRequested(selected.id)}
        onCloseRequestedChange={(value) => { decisions.setCloseRequested(selected.id, value); }}
        onApprove={(reference) => { void decisions.decide(selected, true, reference); }} onReject={() => { void decisions.decide(selected, false); }} service={service} onRefresh={onRefresh} />}
      {selected === null && ordered.length > 0 && <div className="flex h-full items-center justify-center rounded-2xl border border-dashed border-border/70 bg-muted/10 px-6 text-center text-sm text-muted-foreground">{t("incidents.integrationRail.selectAction")}</div>}
    </div>
  </div>;
}

function OperationRecoveryControls({ row, service, disabled, onRefresh }: { row: IntegrationOperation; service: IntegrationOperationsPort; disabled: boolean; onRefresh(): Promise<void> }) {
  const { t } = useTranslation();
  const { canOperate, operatorTitle } = useActionPermissions();
  const [confirmed, setConfirmed] = useState(false);
  const [externalId, setExternalId] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  async function perform(action: () => Promise<void> | undefined) {
    setBusy(true);
    setFailure(null);
    try {
      await action();
      await onRefresh();
    } catch (caught) {
      const reason = caught instanceof Error ? caught.message.trim().slice(0, MAX_REFUSAL_LENGTH) : "";
      setFailure(reason || t("incidents.integrationWrites.error"));
    } finally {
      setBusy(false);
    }
  }
  const terminal = ["succeeded", "reconciled", "failed", "cancelled"].includes(row.status);
  return <div className="mt-2 flex flex-wrap items-center gap-2">
    {failure !== null && <p role="alert" className="w-full rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">{markHiddenCharacters(failure)}</p>}
    {row.status === "uncertain" && service.reconcile && <>
      <label className="flex items-center gap-2 text-sm"><input type="checkbox" className="accent-primary" checked={confirmed} disabled={disabled || busy} onChange={(event) => setConfirmed(event.target.checked)} /> {t("incidents.integrationWrites.inspected")}</label>
      <input className="w-full rounded border border-border bg-background px-2 py-1 text-sm" aria-label={t("incidents.integrationWrites.externalId")} placeholder={t("incidents.integrationWrites.externalId")} value={externalId} onChange={(event) => setExternalId(event.target.value)} disabled={disabled || busy} />
      <Button size="sm" title={operatorTitle} disabled={!canOperate || disabled || busy || !confirmed || !externalId.trim()} onClick={() => { void perform(async () => service.reconcile?.(row.threadId, row.id, true, confirmed, externalId.trim())); }}>{t("incidents.integrationWrites.confirmApplied")}</Button>
      <Button size="sm" variant="outline" title={operatorTitle} disabled={!canOperate || disabled || busy || !confirmed} onClick={() => { void perform(async () => service.reconcile?.(row.threadId, row.id, false, confirmed)); }}>{t("incidents.integrationWrites.confirmNotApplied")}</Button>
    </>}
    {terminal && service.renew && <Button size="sm" variant="outline" title={operatorTitle} disabled={!canOperate || disabled || busy} onClick={() => { void perform(async () => service.renew?.(row.threadId, row.id)); }}>{t("incidents.integrationWrites.renew")}</Button>}
  </div>;
}
