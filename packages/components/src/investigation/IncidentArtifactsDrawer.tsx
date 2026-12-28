import { useRef, useState, type ReactNode, type Ref, type RefObject } from "react";
import { BookOpen, ChevronDown, Clock, FileText, X } from "lucide-react";
import { useTranslation } from "@bitsentry-ce/i18n";
import type { IntegrationOperation } from "@bitsentry-ce/core/features/plugins";
import { Badge } from "../ui/badge";
import type { useIncidentArtifactsData } from "./IncidentArtifactsPanel";
import { RunbookResultsView } from "./IncidentArtifactsRail";
import { useSourceActions } from "./IncidentIntegrationsRail";
import { useOperationDecisions } from "./IntegrationActionsView";
import { AttentionRow, DeliveryItemCard, OperationCard, useOpenCards } from "./IntegrationArtifactCards";
import { needsReview, type IntegrationDelivery } from "./IntegrationDeliveriesView";
import {
  IntegrationSourcesView,
  deadlineLevelLabel,
  deadlineSummary,
  resourceKey,
  useExecutionPanelState,
} from "./IntegrationSourcesView";
import { KnowledgeExecutionPanel } from "./KnowledgeExecutionPanel";
import { OverlayDrawer } from "../ui/overlay-drawer";

const ERROR_BOX = "rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive";
const ROWS = "divide-y divide-border/60";

function DrawerSection({ label, visible, sectionRef, children }: {
  label: string;
  visible: boolean;
  sectionRef?: Ref<HTMLElement>;
  children: ReactNode;
}) {
  return (
    <section ref={sectionRef} aria-label={label} hidden={!visible}>
      <h3 className="pb-1.5 text-xs font-medium text-muted-foreground">{label}</h3>
      {children}
    </section>
  );
}

const scrollTo = (section: RefObject<HTMLElement | null>) => {
  section.current?.scrollIntoView?.({ behavior: "smooth", block: "start" });
};

/**
 * Every artifact of one incident in a drawer that slides over the chat from the right, so the conversation keeps its
 * width. What waits for the engineer is on top, then one section per kind that has items. It closes with its close
 * button, Escape, or a click on the dimmed chat behind it. Sections stay mounted while closed or empty, so a
 * half-filled review survives.
 */
export default function IncidentArtifactsDrawer({
  isOpen,
  onClose,
  threadId,
  disabled,
  onRevisionRequested,
  data,
}: {
  isOpen: boolean;
  onClose: () => void;
  threadId: string;
  disabled: boolean;
  onRevisionRequested?: (requestedEdit: string) => void;
  data: ReturnType<typeof useIncidentArtifactsData>;
}) {
  const {
    sources, actions, deliveryRows, runbookResults, operationRows, deliveryList,
    pendingOperations, reviewDeliveries, dueTickets, now,
    summary: { needYou }, resources, operations, deliveries,
  } = data;
  const { summary: runbookSummary } = runbookResults;
  const { t } = useTranslation();
  const runbookSectionRef = useRef<HTMLElement>(null);
  const sourcesSectionRef = useRef<HTMLElement>(null);

  const sourceActions = useSourceActions(resources, sources.refresh);
  const decisions = useOperationDecisions({ threadId, service: operations, onRefresh: actions.refresh });
  const execution = useExecutionPanelState(sources.rows);
  const cards = useOpenCards();
  const [known, setKnown] = useState<ReadonlySet<string>>(() => new Set());
  const arrived = operationRows.filter((row) => !known.has(row.id));
  if (arrived.length > 0) {
    setKnown(new Set([...known, ...arrived.map((row) => row.id)]));
    const awaiting = arrived.find((row) => row.status === "proposed");
    if (awaiting !== undefined) cards.show(`operation:${awaiting.id}`);
  }

  const sectionOperations = operationRows.filter((row) => row.status !== "proposed");
  const sectionDeliveries = deliveryList.filter((row) => !needsReview(row));
  const showSources = sources.rows.length > 0 || sources.failed || execution.visible;
  const showRunbooks = runbookSummary.count > 0;
  const showActions = sectionOperations.length > 0 || actions.failed || decisions.failed;
  const showDeliveries = sectionDeliveries.length > 0 || deliveryRows.failed;
  const nothingToShow = needYou === 0 && !showSources && !showRunbooks && !showActions && !showDeliveries;
  const title = t("incidents.artifactsPanel.title");

  const operationCard = (row: IntegrationOperation) => {
    if (operations === undefined) return null;
    const cardId = `operation:${row.id}`;
    return (
      <OperationCard
        key={row.id}
        row={row}
        open={cards.isOpen(cardId)}
        onToggle={() => {
          cards.toggle(cardId);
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
    const cardId = `delivery:${row.id}`;
    return (
      <DeliveryItemCard
        key={row.id}
        row={row}
        open={cards.isOpen(cardId)}
        onToggle={() => {
          cards.toggle(cardId);
        }}
        threadId={threadId}
        disabled={disabled}
        service={deliveries}
        onRefresh={deliveryRows.refresh}
      />
    );
  };

  return (
    <OverlayDrawer open={isOpen} onClose={onClose} label={title} data-tour="incidents-artifacts-rail">
      <div className="flex items-center gap-3 px-5 pb-3 pt-5 sm:px-6">
        <h2 className="min-w-0 flex-1 text-lg font-semibold leading-7 tracking-[-0.015em]">{title}</h2>
        <button
          type="button"
          onClick={onClose}
          aria-label={t("incidents.artifactsPanel.close")}
          className="-mr-1.5 flex size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-sm:size-11"
        >
          <X size={16} aria-hidden="true" />
        </button>
      </div>

      <div className="min-h-0 flex-1 space-y-8 overflow-y-auto px-5 pb-5 pt-2 sm:px-6">
        <DrawerSection label={t("incidents.artifactsPanel.needsYouTitle")} visible={needYou > 0}>
          <div className={ROWS}>
            {runbookSummary.pendingDrafts.map((draft) => (
              <AttentionRow
                key={draft.proposalId}
                icon={FileText}
                title={draft.title}
                actionLabel={t("incidents.artifactsPanel.review")}
                onAction={() => { runbookResults.selectDraft(draft.proposalId); scrollTo(runbookSectionRef); }}
                subtitle={[
                  t(draft.kind === "create_new_runbook" ? "common.incidentArtifactsRail.proposal.newRunbook" : "common.incidentArtifactsRail.proposal.runbookUpdate"),
                  t("common.incidentArtifactsRail.proposal.versionOption", { version: draft.version }),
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
                  actionLabel={t("incidents.integrationResources.deadlines.view")}
                  onAction={() => { scrollTo(sourcesSectionRef); }}
                  subtitle={`${deadlineLevelLabel(level, t)} · ${due.detail}`}
                  badge={<Badge variant={due.variant} className="whitespace-nowrap">{due.label}</Badge>}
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
                onAction={() => { runbookResults.selectRun(run.key); scrollTo(runbookSectionRef); }}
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
          </div>
        </DrawerSection>

        <DrawerSection
          label={t("incidents.artifactsPanel.filterRunbooks")}
          visible={showRunbooks}
          sectionRef={runbookSectionRef}
        >
          <RunbookResultsView results={runbookResults} onRevisionRequested={onRevisionRequested} />
        </DrawerSection>

        <DrawerSection
          label={t("incidents.integrationRail.sources")}
          visible={showSources}
          sectionRef={sourcesSectionRef}
        >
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
          {execution.visible && (
            <details className="group border-t border-border/60">
              <summary className="flex cursor-pointer list-none items-center gap-3 py-3 text-sm font-medium [&::-webkit-details-marker]:hidden">
                <BookOpen size={15} aria-hidden="true" className="shrink-0 text-muted-foreground" />
                <span className="flex-1">{t("incidents.artifactsPanel.runSavedRunbook")}</span>
                <ChevronDown size={14} aria-hidden="true" className="text-muted-foreground transition-transform group-open:rotate-180" />
              </summary>
              <KnowledgeExecutionPanel threadId={threadId} disabled={disabled || sourceActions.busy} active={execution.anySelected} hideTitle />
            </details>
          )}
        </DrawerSection>

        <DrawerSection label={t("incidents.integrationRail.ticketActions")} visible={showActions}>
          {(actions.failed || decisions.failed) && (
            <p role="alert" className={ERROR_BOX}>{t("incidents.integrationWrites.error")}</p>
          )}
          <div className={ROWS}>{sectionOperations.map(operationCard)}</div>
        </DrawerSection>

        <DrawerSection label={t("incidents.integrationRail.deliveries")} visible={showDeliveries}>
          {deliveryRows.failed && <p role="alert" className={ERROR_BOX}>{t("incidents.deliveries.error")}</p>}
          <div className={ROWS}>{sectionDeliveries.map(deliveryCard)}</div>
        </DrawerSection>

        {nothingToShow && <p className="text-sm text-muted-foreground">{t("incidents.artifactsPanel.empty")}</p>}
      </div>
    </OverlayDrawer>
  );
}
