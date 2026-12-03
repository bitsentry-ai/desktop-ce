import { QueryClient, useQuery } from "@tanstack/react-query";
import { useDomRef } from "../hooks/useDomRef";
import { useNow } from "../hooks/useNow";
import { useCallback, useId, useMemo, useRef, useState, type ElementType, type KeyboardEvent } from "react";
import { Link2, Plug, Ticket, Webhook, X } from "lucide-react";
import { useTranslation } from "@bitsentry-ce/i18n";
import type { IntegrationOperation, IntegrationResource } from "@bitsentry-ce/core/features/plugins";
import { cn } from "../lib/utils";
import { useBitsentryServices } from "../services/context";
import type { CustomerReportIntakeClient } from "../chat/customerReport";
import { integrationErrorKey } from "./integrationErrorKey";
import { IntegrationActionsView, type IntegrationOperationsPort } from "./IntegrationActionsView";
import { IntegrationDeliveriesView, needsReview, type IntegrationDelivery, type IntegrationDeliveriesPort } from "./IntegrationDeliveriesView";
import { IntegrationSourcesView, type IntegrationResourcesPort } from "./IntegrationSourcesView";
import { z } from "zod";

const integrationsRailViewSchema = z.enum([
  "sources",
  "actions",
  "deliveries",
]);

export type IntegrationsRailView = z.infer<typeof integrationsRailViewSchema>;

/** What the Incident host needs from the rail without owning its data: header counts and the requests awaiting approval. */
export interface IntegrationsRailSummary {
  resourceCount: number;
  selectedCount: number;
  operationCount: number;
  pendingCount: number;
  deliveryCount: number;
  /** Deliveries that failed or whose outcome is unknown. They raise a count on the header entry point and never open the rail. */
  attentionCount: number;
  /** Operations awaiting approval, sorted; the host notices a new proposal by an ID it has not seen for this incident. */
  pendingIds: string[];
}
export interface IntegrationsRailState {
  open: boolean;
  view: IntegrationsRailView;
  /** True when the engineer opened the rail; an automatic opening must not move focus away from the chat. */
  openedByUser: boolean;
  summary: IntegrationsRailSummary;
  toggle(view: IntegrationsRailView): void;
  close(): void;
  setView(view: IntegrationsRailView): void;
  data: ReturnType<typeof useIntegrationsRailData>;
}

interface RailUiState { incidentId: string | null; open: boolean; view: IntegrationsRailView; openedByUser: boolean }
const closedRail = (incidentId: string | null): RailUiState => ({ incidentId, open: false, view: integrationsRailViewSchema.enum.sources, openedByUser: false });
const forIncident = (state: RailUiState, incidentId: string | null) => (state.incidentId === incidentId ? state : closedRail(incidentId));

/**
 * Coordinates the integrations rail with the Runbook rail at the Incident host: one right panel is visible at a time,
 * switching incidents starts closed, and a proposal that was not seen before opens Ticket actions once, only while no
 * rail is open. Polling the same proposal again, or a rail the engineer dismissed, never reopens it.
 */
export function useIntegrationsRailState({ incidentId, runbookRailOpen, closeRunbookRail, resources, operations, deliveries }: {
  incidentId: string | null;
  runbookRailOpen: boolean;
  closeRunbookRail(): void;
} & IntegrationPorts): IntegrationsRailState {
  const [ui, setUi] = useState<RailUiState>(() => closedRail(incidentId));
  const data = useIntegrationsRailData(incidentId, { resources, operations, deliveries });
  const { summary } = data;
  const [seenPendingState, setSeenPendingState] = useState<{ incidentId: string | null; ids: Set<string> }>({ incidentId, ids: new Set() });
  const current = forIncident(ui, incidentId);

  if (seenPendingState.incidentId !== incidentId) {
    setSeenPendingState({ incidentId, ids: new Set() });
  }

  const update = useCallback((patch: Partial<Omit<RailUiState, "incidentId">>) => {
    setUi((previous) => ({ ...forIncident(previous, incidentId), ...patch }));
  }, [incidentId]);
  const toggle = (view: IntegrationsRailView) => {
    setUi((previous) => {
      const state = forIncident(previous, incidentId);
      if (state.open && state.view === view) return { ...state, open: false };
      return { ...state, open: true, view, openedByUser: true };
    });
    closeRunbookRail();
  };
  const close = () => { update({ open: false }); };
  const setView = (view: IntegrationsRailView) => { update({ view }); };

  if (runbookRailOpen && current.open) update({ open: false });
  let seenPending = new Set<string>();
  if (seenPendingState.incidentId === incidentId) seenPending = seenPendingState.ids;
  const arrived = summary.pendingIds.filter((id) => !seenPending.has(id));
  if (arrived.length > 0) {
    const ids = new Set(seenPending);
    arrived.forEach((id) => ids.add(id));
    setSeenPendingState({ incidentId, ids });
    if (!current.open && !runbookRailOpen) {
      setUi((previous) => ({
        ...forIncident(previous, incidentId),
        open: true,
        view: "actions",
        openedByUser: false,
      }));
    }
  }

  return { open: current.open, view: current.view, openedByUser: current.openedByUser, summary, toggle, close, setView, data };
}

type DesktopIntegrationPluginServices = ReturnType<typeof useBitsentryServices>["plugins"];

function buildDesktopIntegrationPorts(plugins: DesktopIntegrationPluginServices) {
  let resources: IntegrationResourcesPort | undefined;
  if (plugins?.listResources) {
    resources = { list: plugins.listResources.bind(plugins), select: plugins.selectResource?.bind(plugins), refresh: plugins.refreshResource?.bind(plugins) };
  }
  let operations: IntegrationOperationsPort | undefined;
  if (plugins?.listOperations && plugins.approveOperation && plugins.cancelOperation) {
    operations = {
      currentUserId: plugins.currentUserId, renew: plugins.renewOperation?.bind(plugins), reconcile: plugins.reconcileOperation?.bind(plugins),
      list: plugins.listOperations.bind(plugins), approve: plugins.approveOperation.bind(plugins), cancel: plugins.cancelOperation.bind(plugins),
    };
  }
  let customerReportIntake: CustomerReportIntakeClient | undefined;
  if (plugins?.getCustomerReportIntake && plugins.answerCustomerReportIntake && plugins.dismissCustomerReportIntake) {
    customerReportIntake = {
      latest: plugins.getCustomerReportIntake.bind(plugins), answer: plugins.answerCustomerReportIntake.bind(plugins), dismiss: plugins.dismissCustomerReportIntake.bind(plugins),
    };
  }
  return { resources, operations, customerReportIntake };
}

/** The desktop ports for the rail and the customer report intake, from whichever plugin capabilities this client exposes. */
export function useDesktopIntegrationPorts(): { resources?: IntegrationResourcesPort; operations?: IntegrationOperationsPort; customerReportIntake?: CustomerReportIntakeClient } {
  const { plugins } = useBitsentryServices();
  return useMemo(() => buildDesktopIntegrationPorts(plugins), [plugins]);
}

function CountPill({ count, pending, attention = 0 }: { count: number; pending: number; attention?: number }) {
  const { t } = useTranslation();
  const needYou = "rounded-full bg-primary/10 px-1.5 py-0.5 text-xs font-medium text-primary";
  if (pending > 0) return <span className={needYou}>{t("incidents.integrationRail.pendingShort", { pending })}</span>;
  if (attention > 0) return <span className={needYou}>{t("incidents.integrationRail.attentionShort", { attention })}</span>;
  return <span className="rounded-full bg-muted px-1.5 py-0.5 text-xs">{count}</span>;
}

function RailTrigger({ active, icon: Icon, label, title, count, pending, attention = 0, onClick }: {
  active: boolean; icon: ElementType; label: string; title: string; count: number; pending: number; attention?: number; onClick(): void;
}) {
  return <button type="button" aria-pressed={active} title={title} onClick={onClick}
    className={cn("flex h-8 shrink-0 items-center gap-1.5 rounded-md border border-border px-2.5 text-[13px] max-sm:h-11 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring", active ? "bg-muted text-foreground" : "hover:bg-muted")}>
    <Icon size={12} aria-hidden="true" />
    {label}
    <CountPill count={count} pending={pending} attention={attention} />
  </button>;
}

/** The header entry points: Sources and Ticket actions, each with its count, styled like the Runbook Results button. */
export function IntegrationsRailTriggers({ state }: { state: Pick<IntegrationsRailState, "open" | "view" | "toggle"> & { summary: IntegrationsRailSummary } }) {
  const { t } = useTranslation();
  const { summary } = state;
  const sourcesActive = state.open && state.view === "sources";
  const actionsActive = state.open && state.view === "actions";
  const deliveriesActive = state.open && state.view === "deliveries";
  return <>
    {(summary.resourceCount > 0 || sourcesActive) && <RailTrigger active={sourcesActive} icon={Link2} label={t("incidents.integrationRail.sources")}
      title={t("incidents.integrationRail.sourcesSubtitle", { linked: summary.resourceCount, selected: summary.selectedCount })}
      count={summary.resourceCount} pending={0} onClick={() => { state.toggle("sources"); }} />}
    {(summary.operationCount > 0 || actionsActive) && <RailTrigger active={actionsActive} icon={Ticket} label={t("incidents.integrationRail.ticketActions")}
      title={t("incidents.integrationRail.actionsSubtitle", { total: summary.operationCount, pending: summary.pendingCount })}
      count={summary.operationCount} pending={summary.pendingCount} onClick={() => { state.toggle("actions"); }} />}
    {(summary.deliveryCount > 0 || deliveriesActive) && <RailTrigger active={deliveriesActive} icon={Webhook} label={t("incidents.integrationRail.deliveries")}
      title={t("incidents.integrationRail.deliveriesSubtitle", { total: summary.deliveryCount, attention: summary.attentionCount })}
      count={summary.deliveryCount} pending={0} attention={summary.attentionCount} onClick={() => { state.toggle("deliveries"); }} />}
  </>;
}

export function usePolledRows<T>(threadId: string, port: { list(threadId: string): Promise<T[]> } | undefined, intervalMs: number) {
  const [client] = useState(() => new QueryClient());
  const scope = useMemo(() => ({ threadId, port, intervalMs }), [threadId, port, intervalMs]);
  const [view, setView] = useState({ scope, generation: 0, rows: [] as T[], failed: false, shown: 0 });
  let current = view;
  if (view.scope !== scope) {
    current = { scope, generation: view.generation + 1, rows: [], failed: false, shown: 0 };
    setView(current);
  }
  const issued = useRef(0);
  const tick = useNow(port === undefined ? null : intervalMs);
  const refresh = useCallback(async () => {
    if (scope.port === undefined) return [];
    const sequence = ++issued.current;
    return scope.port.list(scope.threadId).then((rows) => {
      setView((prev) => prev.scope === scope && prev.shown < sequence ? { ...prev, rows, failed: false, shown: sequence } : prev);
      return rows;
    }, () => {
      setView((prev) => prev.scope === scope && prev.shown < sequence ? { ...prev, failed: true, shown: sequence } : prev);
      return [];
    });
  }, [scope]);
  useQuery({
    queryKey: ["rail-rows", current.generation, tick],
    queryFn: refresh,
    enabled: port !== undefined,
    staleTime: Infinity,
    gcTime: 0,
    networkMode: "always",
  }, client);
  return { rows: current.rows, failed: current.failed, refresh: async () => { await refresh(); }, fail: () => { setView((prev) => ({ ...prev, failed: true })); } };
}

/** One source action at a time: a select or a refresh. A failure becomes the recovery message for its cause; the next attempt clears it. */
export function useSourceActions(resources: IntegrationResourcesPort | undefined, reload: () => Promise<void>) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    void action().then(reload).catch((failure: unknown) => { setError(integrationErrorKey(failure)); }).finally(() => { setBusy(false); });
  };
  return {
    busy, error,
    select: resources?.select === undefined ? undefined : (resource: IntegrationResource, selected: boolean) => { run(async () => resources.select?.(resource, selected)); },
    refresh: resources?.refresh === undefined ? undefined : (resource: IntegrationResource) => { run(async () => resources.refresh?.(resource)); },
  };
}

function ViewTab({ id, panelId, active, label, count, pending, attention = 0, onSelect }: {
  id: string; panelId: string; active: boolean; label: string; count: number; pending: number; attention?: number; onSelect(): void;
}) {
  return <button type="button" role="tab" id={id} aria-selected={active} aria-controls={panelId} onClick={onSelect}
    className={cn("flex flex-1 items-center justify-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
      active ? "border-primary bg-primary/5 text-foreground" : "border-transparent text-muted-foreground hover:bg-muted/40 hover:text-foreground")}>
    {label}
    <CountPill count={count} pending={pending} attention={attention} />
  </button>;
}

/**
 * The integrations rail beside the Incident chat, styled like the Runbook artifact rail: linked sources in one view,
 * ticket actions with their approvals in the other. Both views stay mounted, so switching keeps a half-filled review or
 * a selected operation. The host keys it by incident and decides when it is open.
 */
export function observeRailFocus(aside: HTMLElement) {
  let returnFocus: HTMLElement | null = null;
  const sync = () => {
    if (aside.getAttribute("aria-hidden") === "false") {
      const active = document.activeElement;
      if (aside.contains(active)) return;
      if (active instanceof HTMLElement) returnFocus = active;
      if (aside.dataset.focusOnOpen === "true") aside.focus({ preventScroll: true });
    } else if (aside.contains(document.activeElement)) {
      returnFocus?.focus();
    }
  };
  sync();
  const observer = new MutationObserver(sync);
  observer.observe(aside, { attributes: true, attributeFilter: ["aria-hidden", "data-focus-on-open"] });
  return () => { observer.disconnect(); };
}

interface IntegrationPorts {
  resources?: IntegrationResourcesPort;
  operations?: IntegrationOperationsPort;
  deliveries?: IntegrationDeliveriesPort;
}

function useIntegrationsRailData(threadId: string | null, { resources, operations, deliveries }: IntegrationPorts) {
  const sources = usePolledRows<IntegrationResource>(threadId ?? "", threadId === null ? undefined : resources, 5000);
  const actions = usePolledRows<IntegrationOperation>(threadId ?? "", threadId === null ? undefined : operations, 2500);
  const deliveryRows = usePolledRows<IntegrationDelivery>(threadId ?? "", threadId === null ? undefined : deliveries, 5000);
  const selectedCount = sources.rows.filter((row) => row.selected === true).length;
  const pendingIds = useMemo(() => actions.rows.filter((row) => row.status === "proposed").map((row) => row.id).sort(), [actions.rows]);
  const attentionCount = deliveryRows.rows.filter(needsReview).length;
  const summary = useMemo<IntegrationsRailSummary>(() => ({
    resourceCount: sources.rows.length, selectedCount, operationCount: actions.rows.length, pendingCount: pendingIds.length,
    deliveryCount: deliveryRows.rows.length, attentionCount, pendingIds,
  }), [actions.rows.length, attentionCount, deliveryRows.rows.length, pendingIds, selectedCount, sources.rows.length]);
  return { sources, actions, deliveryRows, summary };
}

type RailProps = Parameters<typeof IncidentIntegrationsRail>[0];

export default function IncidentIntegrationsRail(props: {
  isOpen: boolean;
  view: IntegrationsRailView;
  focusOnOpen?: boolean;
  onViewChange(view: IntegrationsRailView): void;
  onClose(): void;
  threadId: string;
  disabled: boolean;
  data?: ReturnType<typeof useIntegrationsRailData>;
} & IntegrationPorts) {
  if (props.data === undefined) return <StandaloneRail {...props} />;
  return <RailView {...props} data={props.data} />;
}

function StandaloneRail(props: RailProps) {
  const data = useIntegrationsRailData(props.threadId, props);
  return <RailView {...props} data={data} />;
}

function RailView({ isOpen, view, focusOnOpen = false, onViewChange, onClose, threadId, disabled, resources, operations, deliveries, data }: RailProps & { data: ReturnType<typeof useIntegrationsRailData> }) {
  const { sources, actions, deliveryRows, summary } = data;
  const { t } = useTranslation();
  const baseId = useId();
  const asideRef = useDomRef(observeRailFocus);

  const sourceActions = useSourceActions(resources, sources.refresh);
  const tabId = (name: IntegrationsRailView) => `${baseId}-${name}-tab`;
  const panelId = (name: IntegrationsRailView) => `${baseId}-${name}-panel`;
  const handleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key === "Escape" && !event.defaultPrevented) { event.preventDefault(); onClose(); }
  };
  const views: IntegrationsRailView[] = deliveries === undefined ? ["sources", "actions"] : ["sources", "actions", "deliveries"];
  const handleTabListKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    const step = event.key === "ArrowRight" ? 1 : -1;
    const next = views[(views.indexOf(view) + step + views.length) % views.length];
    event.preventDefault();
    onViewChange(next);
    document.getElementById(tabId(next))?.focus();
  };
  const subtitles: Record<IntegrationsRailView, string> = {
    sources: t("incidents.integrationRail.sourcesSubtitle", { linked: summary.resourceCount, selected: summary.selectedCount }),
    actions: t("incidents.integrationRail.actionsSubtitle", { total: summary.operationCount, pending: summary.pendingCount }),
    deliveries: t("incidents.integrationRail.deliveriesSubtitle", { total: summary.deliveryCount, attention: summary.attentionCount }),
  };
  const subtitle = subtitles[view];

  return <aside ref={asideRef} data-focus-on-open={focusOnOpen} tabIndex={-1} data-tour="incidents-integrations-rail" aria-label={t("incidents.integrationRail.title")} aria-hidden={!isOpen} inert={!isOpen} onKeyDown={handleKeyDown}
    className={cn("absolute inset-y-0 right-0 z-20 flex w-full max-w-[430px] flex-col border-l border-border bg-background/95 shadow-2xl outline-none backdrop-blur transition-transform duration-300", isOpen ? "translate-x-0" : "translate-x-full shadow-none")}>
    <div className="flex items-center gap-3 border-b border-border px-4 py-3">
      <div className="flex size-9 items-center justify-center rounded-2xl border border-border bg-muted/20"><Plug size={16} className="text-muted-foreground" aria-hidden="true" /></div>
      <div className="min-w-0 flex-1">
        <div className="text-sm font-semibold">{t("incidents.integrationRail.title")}</div>
        <div className="truncate text-xs text-muted-foreground">{subtitle}</div>
      </div>
      <button type="button" onClick={onClose} aria-label={t("incidents.integrationRail.close")}
        className="flex size-8 items-center justify-center rounded-xl border border-border text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
        <X size={14} />
      </button>
    </div>
    <div role="tablist" aria-label={t("incidents.integrationRail.views")} onKeyDown={handleTabListKeyDown} className="flex gap-1 border-b border-border px-4 py-2">
      <ViewTab id={tabId("sources")} panelId={panelId("sources")} active={view === "sources"} label={t("incidents.integrationRail.sources")} count={summary.resourceCount} pending={0} onSelect={() => { onViewChange("sources"); }} />
      <ViewTab id={tabId("actions")} panelId={panelId("actions")} active={view === "actions"} label={t("incidents.integrationRail.ticketActions")} count={summary.operationCount} pending={summary.pendingCount} onSelect={() => { onViewChange("actions"); }} />
      {deliveries !== undefined && <ViewTab id={tabId("deliveries")} panelId={panelId("deliveries")} active={view === "deliveries"} label={t("incidents.integrationRail.deliveries")} count={summary.deliveryCount} pending={0} attention={summary.attentionCount} onSelect={() => { onViewChange("deliveries"); }} />}
    </div>
    <div role="tabpanel" id={panelId("sources")} aria-labelledby={tabId("sources")} className={cn("min-h-0 flex-1 overflow-y-auto px-4 py-4", view === "sources" ? "block" : "hidden")}>
      <IntegrationSourcesView threadId={threadId} rows={sources.rows} failed={sources.failed} disabled={disabled || sourceActions.busy} onSelect={sourceActions.select} onRefresh={sourceActions.refresh} actionError={sourceActions.error} />
    </div>
    <div role="tabpanel" id={panelId("actions")} aria-labelledby={tabId("actions")} className={cn("min-h-0 flex-1 flex-col", view === "actions" ? "flex" : "hidden")}>
      {operations === undefined && <p className="px-4 py-4 text-sm text-muted-foreground">{t("incidents.integrationRail.noActions")}</p>}
      {operations !== undefined && <IntegrationActionsView threadId={threadId} rows={actions.rows} failed={actions.failed} disabled={disabled} service={operations} onRefresh={actions.refresh} />}
    </div>
    {deliveries !== undefined && <div role="tabpanel" id={panelId("deliveries")} aria-labelledby={tabId("deliveries")} className={cn("min-h-0 flex-1 overflow-y-auto px-4 py-4", view === "deliveries" ? "block" : "hidden")}>
      <IntegrationDeliveriesView threadId={threadId} rows={deliveryRows.rows} failed={deliveryRows.failed} disabled={disabled} service={deliveries} onRefresh={deliveryRows.refresh} />
    </div>}
  </aside>;
}
