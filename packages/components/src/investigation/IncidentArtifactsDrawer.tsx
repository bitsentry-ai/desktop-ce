import {
  useId,
  useRef,
  useState,
  type ElementType,
  type ReactNode,
  type Ref,
} from "react";
import {
  AlertTriangle,
  BookOpen,
  ChevronDown,
  Clock,
  FileText,
  Link2,
  Ticket,
  Webhook,
  X,
} from "lucide-react";
import { useTranslation } from "@bitsentry-ce/i18n";
import type { IntegrationOperation } from "@bitsentry-ce/core/features/plugins";
import { Badge } from "../ui/badge";
import { cn } from "../lib/utils";
import type { ArtifactsFilter } from "./artifacts-panel-state";
import type { useIncidentArtifactsData } from "./IncidentArtifactsPanel";
import { RunbookResultsView } from "./IncidentArtifactsRail";
import { useSourceActions } from "./IncidentIntegrationsRail";
import { useOperationDecisions } from "./IntegrationActionsView";
import {
  AttentionRow,
  DeliveryItemCard,
  OperationCard,
  useOpenCards,
} from "./IntegrationArtifactCards";
import {
  needsReview,
  type IntegrationDelivery,
} from "./IntegrationDeliveriesView";
import {
  IntegrationSourcesView,
  deadlineLevelLabel,
  deadlineSummary,
  resourceKey,
  useExecutionPanelState,
} from "./IntegrationSourcesView";
import { KnowledgeExecutionPanel } from "./KnowledgeExecutionPanel";
import { OverlayDrawer } from "../ui/overlay-drawer";

const COUNT_PILL =
  "rounded-full bg-muted px-1.5 text-xs tabular-nums leading-5 text-muted-foreground";
const EMPTY_NOTE = "py-2 text-sm text-muted-foreground";
const ERROR_BOX =
  "rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive";

const operationCardId = (id: string) => `operation:${id}`;
const deliveryCardId = (id: string) => `delivery:${id}`;
const shownCount = (failed: boolean, count: number): number | undefined => {
  if (failed && count === 0) return undefined;
  return count;
};

function draftKindLabelKey(kind: string) {
  if (kind === "create_new_runbook") {
    return "common.incidentArtifactsRail.proposal.newRunbook";
  }
  return "common.incidentArtifactsRail.proposal.runbookUpdate";
}

function FilterChip({
  active,
  label,
  count,
  onSelect,
}: {
  active: boolean;
  label: string;
  count: number;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onSelect}
      className={cn(
        "flex h-8 items-center gap-1.5 rounded-full border px-3 text-[13px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-sm:h-10",
        active && "border-foreground bg-foreground text-background",
        !active &&
          "border-border text-muted-foreground hover:bg-muted/60 hover:text-foreground",
      )}
    >
      {label}
      <span className={cn("tabular-nums", !active && "text-foreground/70")}>
        {count}
      </span>
    </button>
  );
}

function SectionHeading({
  icon: Icon,
  label,
  count,
}: {
  icon: ElementType;
  label: string;
  count?: number;
}) {
  return (
    <div className="mb-3 flex items-center gap-2 text-foreground">
      <Icon size={15} aria-hidden="true" className="text-muted-foreground" />
      <h3 className="text-sm font-semibold">{label}</h3>
      {count !== undefined && <span className={COUNT_PILL}>{count}</span>}
    </div>
  );
}

function Section({
  label,
  visible,
  sectionRef,
  children,
}: {
  label: string;
  visible: boolean;
  sectionRef?: Ref<HTMLElement>;
  children: ReactNode;
}) {
  return (
    <section ref={sectionRef} aria-label={label} hidden={!visible}>
      {children}
    </section>
  );
}

function DrawerHeading({
  title,
  total,
  needYou,
  onClose,
}: {
  title: string;
  total: number;
  needYou: number;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex items-start gap-3 px-5 pb-3 pt-5 sm:px-6">
      <div className="min-w-0 flex-1">
        <h2 className="text-lg font-semibold leading-7 tracking-[-0.015em]">
          {title}
        </h2>
        <p className="truncate text-[13px] text-muted-foreground">
          {t("incidents.artifactsPanel.itemCount", { count: total })}
          {needYou > 0 && (
            <>
              {" · "}
              <span className="font-medium text-primary">
                {t("incidents.artifactsPanel.needYou", { count: needYou })}
              </span>
            </>
          )}
        </p>
      </div>
      <button
        type="button"
        onClick={onClose}
        aria-label={t("incidents.artifactsPanel.close")}
        className="-mr-1.5 flex size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-sm:size-11"
      >
        <X size={16} aria-hidden="true" />
      </button>
    </div>
  );
}

function SavedRunbookFooter({
  threadId,
  disabled,
  active,
}: {
  threadId: string;
  disabled: boolean;
  active: boolean;
}) {
  const { t } = useTranslation();
  const footerId = useId();
  const [footerOpen, setFooterOpen] = useState(false);
  return (
    <div className="shrink-0 border-t border-border">
      <button
        type="button"
        aria-expanded={footerOpen}
        aria-controls={footerId}
        onClick={() => {
          setFooterOpen((open) => !open);
        }}
        className="flex w-full items-center gap-2 px-5 py-3 text-left text-sm font-medium transition-colors hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:px-6"
      >
        <BookOpen size={14} aria-hidden="true" />
        <span className="flex-1">
          {t("incidents.artifactsPanel.runSavedRunbook")}
        </span>
        <ChevronDown
          size={14}
          aria-hidden="true"
          className={cn(
            "text-muted-foreground transition-transform",
            footerOpen && "rotate-180",
          )}
        />
      </button>
      <div
        id={footerId}
        hidden={!footerOpen}
        className="max-h-[50vh] overflow-y-auto px-5 pb-4 sm:px-6"
      >
        <KnowledgeExecutionPanel
          threadId={threadId}
          disabled={disabled}
          active={active}
          hideTitle
        />
      </div>
    </div>
  );
}

/**
 * Every artifact of one incident in a drawer that slides over the chat from the right, so the conversation keeps its
 * width. What waits for the engineer is on top, and the filters narrow the rest to one kind. It closes with its close
 * button, Escape, or a click on the dimmed chat behind it. Its data, polling and approvals are the ones the CE
 * artifacts panel uses; sections stay mounted while closed or filtered out, so a half-filled review survives. A host
 * with no integrations, like Desktop, holds only runbook results and drafts: the drawer is then titled after them and
 * shows no filters.
 */
export default function IncidentArtifactsDrawer({
  isOpen,
  filter,
  onFilterChange,
  onClose,
  threadId,
  disabled,
  onRevisionRequested,
  data,
}: {
  isOpen: boolean;
  filter: ArtifactsFilter;
  onFilterChange: (filter: ArtifactsFilter) => void;
  onClose: () => void;
  threadId: string;
  disabled: boolean;
  onRevisionRequested?: (requestedEdit: string) => void;
  data: ReturnType<typeof useIncidentArtifactsData>;
}) {
  const {
    sources,
    actions,
    deliveryRows,
    runbookResults,
    operationRows,
    deliveryList,
    pendingOperations,
    reviewDeliveries,
    dueTickets,
    now,
    summary: { total, needYou },
    resources,
    operations,
    deliveries,
  } = data;
  const { summary: runbookSummary } = runbookResults;
  const { t } = useTranslation();
  const runbookSectionRef = useRef<HTMLElement>(null);

  const sourceActions = useSourceActions(resources, sources.refresh);
  const decisions = useOperationDecisions({
    threadId,
    service: operations,
    onRefresh: actions.refresh,
  });
  const execution = useExecutionPanelState(sources.rows);
  const cards = useOpenCards();
  const [known, setKnown] = useState<ReadonlySet<string>>(() => new Set());
  const arrived = operationRows.filter((row) => !known.has(row.id));
  if (arrived.length > 0) {
    setKnown(new Set([...known, ...arrived.map((row) => row.id)]));
    const awaiting = arrived.find((row) => row.status === "proposed");
    if (awaiting !== undefined) cards.show(operationCardId(awaiting.id));
  }

  const scrollToRunbooks = () => {
    runbookSectionRef.current?.scrollIntoView?.({
      behavior: "smooth",
      block: "start",
    });
  };
  const reviewDraft = (proposalId: string) => {
    runbookResults.selectDraft(proposalId);
    scrollToRunbooks();
  };
  const viewRun = (key: string) => {
    runbookResults.selectRun(key);
    scrollToRunbooks();
  };

  const everything = filter === "all";
  const sectionOperations = operationRows.filter(
    (row) => !everything || row.status !== "proposed",
  );
  const sectionDeliveries = deliveryList.filter(
    (row) => !everything || !needsReview(row),
  );
  const showNeedsYou = everything && needYou > 0;
  const showSources =
    filter === "sources" ||
    (everything && (sources.rows.length > 0 || sources.failed));
  const showRunbooks =
    filter === "runbooks" || (everything && runbookSummary.count > 0);
  const showActions =
    filter === "actions" ||
    (everything &&
      (sectionOperations.length > 0 || actions.failed || decisions.failed));
  const showDeliveries =
    deliveries !== undefined &&
    (filter === "deliveries" ||
      (everything && (sectionDeliveries.length > 0 || deliveryRows.failed)));
  const runbooksOnly =
    resources === undefined &&
    operations === undefined &&
    deliveries === undefined;
  let title = t("incidents.artifactsPanel.title");
  if (runbooksOnly) title = t("common.incidents.runbookResults");
  const nothingToShow =
    everything &&
    total === 0 &&
    !sources.failed &&
    !actions.failed &&
    !deliveryRows.failed;

  const categories: { key: ArtifactsFilter; label: string; count: number }[] = [
    {
      key: "sources",
      label: t("incidents.integrationRail.sources"),
      count: sources.rows.length,
    },
    {
      key: "runbooks",
      label: t("incidents.artifactsPanel.filterRunbooks"),
      count: runbookSummary.count,
    },
    {
      key: "actions",
      label: t("incidents.integrationRail.ticketActions"),
      count: operationRows.length,
    },
  ];
  if (deliveries !== undefined) {
    categories.push({
      key: "deliveries",
      label: t("incidents.integrationRail.deliveries"),
      count: deliveryRows.rows.length,
    });
  }

  const operationCard = (row: IntegrationOperation) => {
    if (operations === undefined) return null;
    return (
      <OperationCard
        key={row.id}
        row={row}
        open={cards.isOpen(operationCardId(row.id))}
        onToggle={() => {
          cards.toggle(operationCardId(row.id));
        }}
        disabled={disabled}
        decisions={decisions}
        service={operations}
        onRefresh={actions.refresh}
      />
    );
  };
  const deliveryCard = (row: IntegrationDelivery) => {
    if (deliveries === undefined) return null;
    return (
      <DeliveryItemCard
        key={row.id}
        row={row}
        open={cards.isOpen(deliveryCardId(row.id))}
        onToggle={() => {
          cards.toggle(deliveryCardId(row.id));
        }}
        threadId={threadId}
        disabled={disabled}
        service={deliveries}
        onRefresh={deliveryRows.refresh}
      />
    );
  };

  return (
    <OverlayDrawer
      open={isOpen}
      onClose={onClose}
      label={title}
      data-tour="incidents-artifacts-rail"
    >
      <DrawerHeading
        title={title}
        total={total}
        needYou={needYou}
        onClose={onClose}
      />
      {!runbooksOnly && (
        <div
          role="group"
          aria-label={t("incidents.artifactsPanel.filters")}
          className="flex flex-wrap gap-1.5 border-b border-border px-5 pb-4 sm:px-6"
        >
          <FilterChip
            active={everything}
            label={t("incidents.artifactsPanel.filterAll")}
            count={total}
            onSelect={() => {
              onFilterChange("all");
            }}
          />
          {categories
            .filter((category) => category.count > 0 || category.key === filter)
            .map((category) => (
              <FilterChip
                key={category.key}
                active={filter === category.key}
                label={category.label}
                count={category.count}
                onSelect={() => {
                  onFilterChange(category.key);
                }}
              />
            ))}
        </div>
      )}

      <div className="min-h-0 flex-1 space-y-8 overflow-y-auto px-5 py-5 sm:px-6">
        {showNeedsYou && (
          <section
            aria-label={t("incidents.artifactsPanel.needsYouTitle")}
            className="space-y-2 rounded-xl border border-primary/25 bg-primary/5 p-3"
          >
            <h3 className="flex items-center gap-1.5 px-1 text-sm font-semibold text-primary">
              <AlertTriangle size={14} aria-hidden="true" />
              {t("incidents.artifactsPanel.needsYouTitle")}
              <span className="rounded-full bg-primary/10 px-1.5 text-xs tabular-nums leading-5">
                {needYou}
              </span>
            </h3>
            {runbookSummary.pendingDrafts.map((draft) => (
              <AttentionRow
                key={draft.proposalId}
                icon={FileText}
                title={draft.title}
                actionLabel={t("incidents.artifactsPanel.review")}
                onAction={() => {
                  reviewDraft(draft.proposalId);
                }}
                subtitle={[
                  t(draftKindLabelKey(draft.kind)),
                  t("common.incidentArtifactsRail.proposal.versionOption", {
                    version: draft.version,
                  }),
                  t("incidents.artifactsPanel.pendingApproval"),
                ].join(" · ")}
              />
            ))}
            {dueTickets.map(({ row, level, status }) => {
              const due = deadlineSummary(status, now, t);
              return (
                <AttentionRow
                  key={`deadline:${resourceKey(row)}`}
                  icon={Clock}
                  title={row.title}
                  actionLabel={t(
                    "incidents.integrationResources.deadlines.view",
                  )}
                  onAction={() => {
                    onFilterChange("sources");
                  }}
                  subtitle={`${deadlineLevelLabel(level, t)} · ${due.detail}`}
                  badge={
                    <Badge variant={due.variant} className="whitespace-nowrap">
                      {due.label}
                    </Badge>
                  }
                />
              );
            })}
            {pendingOperations.map(operationCard)}
            {reviewDeliveries.map(deliveryCard)}
            {runbookSummary.failedRuns.map((run) => (
              <AttentionRow
                key={run.key}
                icon={FileText}
                title={run.title}
                actionLabel={t("incidents.artifactsPanel.viewRun")}
                onAction={() => {
                  viewRun(run.key);
                }}
                subtitle={t("common.incidentArtifactsRail.stepsComplete", {
                  completed: run.completedSteps,
                  total: run.totalSteps,
                })}
                badge={
                  <span className="rounded-full bg-destructive/15 px-2 py-0.5 text-xs font-medium text-destructive">
                    {t("common.incidentArtifactsRail.status.failed")}
                  </span>
                }
              />
            ))}
          </section>
        )}

        <Section
          label={t("incidents.integrationRail.sources")}
          visible={showSources}
        >
          <SectionHeading
            icon={Link2}
            label={t("incidents.integrationRail.sources")}
            count={shownCount(sources.failed, sources.rows.length)}
          />
          <IntegrationSourcesView
            threadId={threadId}
            rows={sources.rows}
            failed={sources.failed}
            disabled={disabled || sourceActions.busy}
            onSelect={sourceActions.select}
            onRefresh={sourceActions.refresh}
            actionError={sourceActions.error}
            showExecution={false}
          />
        </Section>

        <Section
          label={t("common.incidentArtifactsRail.runbookResults")}
          visible={showRunbooks}
          sectionRef={runbookSectionRef}
        >
          <SectionHeading
            icon={FileText}
            label={t("common.incidentArtifactsRail.runbookResults")}
            count={runbookSummary.count}
          />
          <RunbookResultsView
            results={runbookResults}
            onRevisionRequested={onRevisionRequested}
          />
        </Section>

        <Section
          label={t("incidents.integrationRail.ticketActions")}
          visible={showActions}
        >
          <SectionHeading
            icon={Ticket}
            label={t("incidents.integrationRail.ticketActions")}
            count={shownCount(actions.failed, operationRows.length)}
          />
          <div className="space-y-2">
            {(actions.failed || decisions.failed) && (
              <p role="alert" className={ERROR_BOX}>
                {t("incidents.integrationWrites.error")}
              </p>
            )}
            {sectionOperations.map(operationCard)}
            {operationRows.length === 0 && !actions.failed && (
              <p className={EMPTY_NOTE}>
                {t("incidents.integrationRail.noActions")}
              </p>
            )}
          </div>
        </Section>

        <Section
          label={t("incidents.integrationRail.deliveries")}
          visible={showDeliveries}
        >
          <SectionHeading
            icon={Webhook}
            label={t("incidents.integrationRail.deliveries")}
            count={shownCount(deliveryRows.failed, deliveryRows.rows.length)}
          />
          <div className="space-y-2">
            {deliveryRows.failed && (
              <p role="alert" className={ERROR_BOX}>
                {t("incidents.deliveries.error")}
              </p>
            )}
            {sectionDeliveries.map(deliveryCard)}
            {deliveryRows.rows.length === 0 && !deliveryRows.failed && (
              <p className={EMPTY_NOTE}>
                {t("incidents.integrationRail.noDeliveries")}
              </p>
            )}
          </div>
        </Section>

        {nothingToShow && (
          <p className={EMPTY_NOTE}>{t("incidents.artifactsPanel.empty")}</p>
        )}
      </div>

      {execution.visible && (
        <SavedRunbookFooter
          threadId={threadId}
          disabled={disabled || sourceActions.busy}
          active={execution.anySelected}
        />
      )}
    </OverlayDrawer>
  );
}
