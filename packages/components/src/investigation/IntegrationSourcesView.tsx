import { useState } from "react";
import { Check, FileText, Link2, RefreshCw, Ticket } from "lucide-react";
import { EmptyState } from "../ui/empty-state";
import { getCurrentLocale, useTranslation } from "@bitsentry-ce/i18n";
import { DEADLINE_LEVELS, ticketDeadlineStatus, type DeadlineLevel, type DeadlineStatus, type IntegrationResource } from "@bitsentry-ce/core/features/plugins";
import { markHiddenCharacters } from "../lib/mark-hidden-characters";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { KnowledgeExecutionPanel } from "./KnowledgeExecutionPanel";
import { useNow } from "../hooks/useNow";
import { relativeTime } from "./relative-time";
export interface IntegrationResourcesPort { refresh?(resource: IntegrationResource): Promise<void>; select?(resource: IntegrationResource, selected: boolean): Promise<void>; list(threadId: string): Promise<IntegrationResource[]>; }

type BadgeVariant = "success" | "info" | "warning" | "secondary" | "destructive";
const SOLVED = new Set(["resolved", "closed"]);
const IN_PROGRESS = new Set(["assigned", "pending", "escalated_tto", "escalated_ttr", "waiting_for_approval"]);

/** A short scalar from the stored state; empty text and a zero id mean "not set" and are never shown. */
function fact(value: unknown): string {
  if (typeof value !== "string" && typeof value !== "number") return "";
  const text = String(value).trim();
  return text === "" || text === "0" ? "" : text;
}
function firstFact(state: IntegrationResource["state"], keys: string[]): string {
  for (const key of keys) {
    const value = fact(state[key]);
    if (value !== "") return value;
  }
  return "";
}
function ticketBadge(status: string): { variant: BadgeVariant; label: string } | null {
  if (status === "") return null;
  const key = status.toLowerCase();
  let variant: BadgeVariant = "secondary";
  if (SOLVED.has(key)) variant = "success";
  else if (key === "new") variant = "info";
  else if (IN_PROGRESS.has(key)) variant = "warning";
  return { variant, label: status.replaceAll("_", " ") };
}
const shortId = (id: string) => (id.length > 8 ? id.slice(0, 8) : id);
const STALE_AFTER_MS = 300_000;
export function resourceKey(row: IntegrationResource) { return `${row.connectionId}:${row.resourceType}:${row.externalId}`; }

type Translate = ReturnType<typeof useTranslation>["t"];
interface CardView { referenceLine: string; badge: { variant: BadgeVariant; label: string } | null; facts: Array<[string, string]>; openLabel: string }

function ticketView(row: IntegrationResource, t: Translate): CardView {
  const className = fact(row.state.className);
  const reference = firstFact(row.state, ["ref", "reference"]);
  const identity = className === "" ? `#${row.externalId}` : `${className} #${row.externalId}`;
  return {
    referenceLine: reference === "" ? identity : `${reference} · ${identity}`,
    badge: ticketBadge(firstFact(row.state, ["status", "state", "lifecycle"])),
    facts: [
      [t("incidents.integrationResources.team"), firstFact(row.state, ["team_id", "team"])],
      [t("incidents.integrationResources.agent"), firstFact(row.state, ["agent_id", "agent"])],
      [t("incidents.integrationResources.requestType"), firstFact(row.state, ["request_type"])],
    ],
    openLabel: t("incidents.integrationResources.openInTicketSystem"),
  };
}
function documentView(row: IntegrationResource, t: Translate): CardView {
  const updated = fact(row.state.updatedAt);
  const published = fact(row.state.publishedAt) !== "";
  return {
    referenceLine: shortId(row.externalId),
    badge: published ? { variant: "success", label: t("incidents.integrationResources.published") } : { variant: "secondary", label: t("incidents.integrationResources.draft") },
    facts: [
      [t("incidents.integrationResources.updated"), updated === "" ? "" : new Date(updated).toLocaleDateString(getCurrentLocale())],
      [t("incidents.integrationResources.collection"), shortId(fact(row.state.collectionId))],
    ],
    openLabel: t("incidents.integrationResources.openInKnowledgeBase"),
  };
}

/** A deadline time: the clock time today, with the date on any other day. */
export function deadlineTime(iso: string, now: number): string {
  const date = new Date(iso);
  const sameDay = date.toDateString() === new Date(now).toDateString();
  return sameDay ? date.toLocaleTimeString(getCurrentLocale(), { hour: "2-digit", minute: "2-digit" }) : date.toLocaleString(getCurrentLocale(), { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

const DEADLINE_KEY = "incidents.integrationResources.deadlines";
export function deadlineLevelLabel(level: DeadlineLevel, t: Translate) { return t(`${DEADLINE_KEY}.${level}`); }

function metDeadlineVariant(late: boolean | null): BadgeVariant {
  if (late === null) return "secondary";
  return late ? "warning" : "success";
}

/** How one deadline reads on a card: a short status and the time it refers to. */
export type DeadlineSummary = { variant: BadgeVariant; label: string; detail: string };

export function deadlineSummary(status: DeadlineStatus, now: number, t: Translate): DeadlineSummary {
  switch (status.kind) {
    case "pending": return { variant: "info", label: t(`${DEADLINE_KEY}.pending`, { minutes: status.minutesLeft }), detail: t(`${DEADLINE_KEY}.due`, { time: deadlineTime(status.dueAt, now) }) };
    case "overdue": return { variant: "destructive", label: t(`${DEADLINE_KEY}.overdue`, { minutes: status.minutesOverdue }), detail: t(`${DEADLINE_KEY}.due`, { time: deadlineTime(status.dueAt, now) }) };
    // A level met without a recorded time is not shown as on time.
    case "met": return { variant: metDeadlineVariant(status.late), label: t(status.late === true ? `${DEADLINE_KEY}.metLate` : `${DEADLINE_KEY}.met`), detail: status.metAt === null ? t(`${DEADLINE_KEY}.metTimeUnknown`) : t(`${DEADLINE_KEY}.metAt`, { time: deadlineTime(status.metAt, now) }) };
    case "no_target": return { variant: "secondary", label: t(`${DEADLINE_KEY}.noTarget`), detail: status.priority === null ? t(`${DEADLINE_KEY}.noPriority`) : t(`${DEADLINE_KEY}.priority`, { priority: status.priority }) };
    case "not_started": return { variant: "secondary", label: t(`${DEADLINE_KEY}.notStarted`), detail: "" };
  }
}

/** The L1 response and L2 acknowledgement deadlines of a ticket, when its connection tracks them. */
function TicketDeadlines({ row }: { row: IntegrationResource }) {
  const { t } = useTranslation();
  const now = useNow(30_000);
  const status = ticketDeadlineStatus(row.state, now);
  if (status === null) return null;
  return <section aria-label={t(`${DEADLINE_KEY}.title`)} className="space-y-1.5 pt-1">
    <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
      <span className="font-medium">{t(`${DEADLINE_KEY}.title`)}</span>
      {status.priority !== null && <span>{t(`${DEADLINE_KEY}.priority`, { priority: status.priority })}</span>}
    </div>
    <dl className="space-y-1">
      {DEADLINE_LEVELS.map((level) => {
        const summary = deadlineSummary(status[level], now, t);
        return <div key={level} className="flex min-w-0 items-center gap-2 text-sm">
          <dt className="min-w-0 flex-1 truncate">{deadlineLevelLabel(level, t)}</dt>
          <dd className="flex shrink-0 items-center gap-1.5">
            {summary.detail !== "" && <span className="text-xs text-muted-foreground">{summary.detail}</span>}
            <Badge variant={summary.variant} className="whitespace-nowrap">{summary.label}</Badge>
          </dd>
        </div>;
      })}
    </dl>
  </section>;
}

function ResourceCard({ row: stored, disabled, onToggle, onRefresh }: { row: IntegrationResource; disabled: boolean; onToggle?: (selected: boolean) => void; onRefresh?: () => void }) {
  const { t } = useTranslation();
  const now = useNow();
  const row = markHiddenCharacters(stored);
  const selected = row.selected === true;
  const Icon = row.resourceType === "ticket" ? Ticket : FileText;
  const { referenceLine, badge, facts, openLabel } = row.resourceType === "ticket" ? ticketView(row, t) : documentView(row, t);
  const shownFacts = facts.filter(([, value]) => value !== "");
  const deleted = row.state.deleted === true;
  const stale = !deleted && now - Date.parse(row.observedAt) > STALE_AFTER_MS;
  const details = shownFacts.map(([label, value]) => `${label}: ${value}`).join("\n");
  return <article aria-label={row.title} className="flex min-w-0 items-start gap-3 py-3">
    <Icon size={15} className="mt-0.5 shrink-0 text-muted-foreground" aria-hidden="true" />
    <div className="min-w-0 flex-1 space-y-1">
      <div className="flex min-w-0 items-center gap-2">
        <a href={stored.url} target="_blank" rel="noopener noreferrer" title={openLabel} className="min-w-0 truncate rounded-sm text-sm font-medium hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">{row.title}</a>
        {badge !== null && <Badge variant={badge.variant} className="shrink-0 capitalize">{badge.label}</Badge>}
      </div>
      <p className="truncate text-xs text-muted-foreground" title={`${referenceLine}\n${details}`.trim()}>
        <span>{row.connectionName}</span> · <span>{referenceLine}</span> · <time dateTime={row.observedAt} title={t("incidents.integrationResources.observedAt", { time: new Date(row.observedAt).toLocaleString(getCurrentLocale()) })}>{relativeTime(row.observedAt, now)}</time>
      </p>
      {deleted && <p role="status" className="text-xs font-medium text-foreground">{t("incidents.integrationRecovery.deleted")}</p>}
      {stale && <p className="text-xs text-muted-foreground">{t("incidents.integrationRecovery.staleCard")}</p>}
      {row.resourceType === "ticket" && <TicketDeadlines row={row} />}
    </div>
    <div className="flex shrink-0 items-center gap-1.5">
      {onRefresh !== undefined && <Button type="button" size="sm" variant="ghost" disabled={disabled} onClick={onRefresh} title={t("incidents.integrationRecovery.refresh")}>
        <RefreshCw aria-hidden="true" /><span className="sr-only">{t("incidents.integrationRecovery.refresh")}</span>
      </Button>}
      {onToggle !== undefined && <Button type="button" size="sm" variant={selected ? "default" : "outline"} aria-pressed={selected} disabled={disabled} onClick={() => { onToggle(!selected); }}>
        {selected && <Check aria-hidden="true" />}
        {t(selected ? "incidents.integrationResources.sourceSelected" : "incidents.integrationResources.useAsSource")}
      </Button>}
    </div>
  </article>;
}

/**
 * Whether the saved-runbook review is shown for these sources. Once a source was selected the review stays mounted, so a
 * running execution is not lost when the last one is unchecked; `anySelected` only decides whether its controls are shown.
 */
export function useExecutionPanelState(rows: IntegrationResource[]) {
  const anySelected = rows.some((row) => row.selected === true);
  const [everSelected, setEverSelected] = useState(false);
  if (anySelected && !everSelected) setEverSelected(true);
  return { anySelected, visible: anySelected || everSelected };
}

/**
 * The Sources view of the integrations rail: every linked ticket and document in one column, the source toggle on
 * each card, and the saved-runbook review below them once a source is selected.
 */
export function IntegrationSourcesView({ threadId, rows, failed, disabled, onSelect, onRefresh, actionError = null, showExecution = true }: {
  threadId: string;
  rows: IntegrationResource[];
  failed: boolean;
  disabled: boolean;
  /** Absent when the product cannot refresh a linked resource; the cards then show no refresh control. */
  onRefresh?: (resource: IntegrationResource) => void;
  /** The recovery message for the last select or refresh that failed. */
  actionError?: string | null;
  /** Absent when the product cannot select sources; the cards then show no toggle. */
  onSelect?: (resource: IntegrationResource, selected: boolean) => void;
  /** False where the host shows the saved-runbook review itself, outside this list. */
  showExecution?: boolean;
}) {
  const { t } = useTranslation();
  const execution = useExecutionPanelState(rows);
  return <div className="space-y-3">
    {actionError !== null && <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">{t(actionError)}</p>}
    {failed && <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">{t("incidents.integrationResources.error")}</p>}
    {rows.length === 0 && !failed && <EmptyState icon={Link2} title={t("incidents.integrationRail.noSources")} className="py-8" />}
    <div className="divide-y divide-border/60">{rows.map((row) => <ResourceCard key={resourceKey(row)} row={row} disabled={disabled} onToggle={onSelect === undefined ? undefined : (selected) => { onSelect(row, selected); }} onRefresh={onRefresh === undefined ? undefined : () => { onRefresh(row); }} />)}</div>
    {showExecution && execution.visible && <KnowledgeExecutionPanel threadId={threadId} disabled={disabled} active={execution.anySelected} />}
  </div>;
}
