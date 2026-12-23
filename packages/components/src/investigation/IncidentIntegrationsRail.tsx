import { replaceEqualDeep } from "@tanstack/react-query";
import { useCallback, useId, useMemo, useState, useSyncExternalStore, type ElementType, type KeyboardEvent } from "react";
import { Link2, Plug, Ticket, Webhook, X } from "lucide-react";
import { useTranslation } from "@bitsentry-ce/i18n";
import type { IntegrationOperation, IntegrationResource } from "@bitsentry-ce/core/features/plugins";
import { cn } from "../lib/utils";
import { OverlayDrawer } from "../ui/overlay-drawer";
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
  summary: IntegrationsRailSummary;
  toggle(view: IntegrationsRailView): void;
  close(): void;
  setView(view: IntegrationsRailView): void;
  data: ReturnType<typeof useIntegrationsRailData>;
}

interface RailUiState { incidentId: string | null; open: boolean; view: IntegrationsRailView }
const closedRail = (incidentId: string | null): RailUiState => ({ incidentId, open: false, view: integrationsRailViewSchema.enum.sources });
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
      return { ...state, open: true, view };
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
      }));
    }
  }

  return { open: current.open, view: current.view, summary, toggle, close, setView, data };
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

interface PolledRowsSnapshot<T> { rows: T[]; failed: boolean }
const emptyPolledRows: PolledRowsSnapshot<never> = { rows: [], failed: false };
const IDLE_BACKOFF_AFTER_UNCHANGED = 4;

function isPageHidden(): boolean {
  return typeof document !== "undefined" && document.visibilityState === "hidden";
}

function isWindowFocused(): boolean {
  return typeof document === "undefined" || typeof document.hasFocus !== "function" ? true : document.hasFocus();
}

class PolledRowsStore<T> {
  private snapshot: PolledRowsSnapshot<T> = emptyPolledRows;
  private listeners = new Set<() => void>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private armedDelayMs: number | undefined;
  private issued = 0;
  private shown = 0;
  private hasFirstResponse = false;
  private unchangedPolls = 0;
  private windowFocused = isWindowFocused();
  private lastRefreshAt = 0;
  private readonly port: { list(threadId: string): Promise<T[]> };
  private readonly threadId: string;
  private readonly intervalMs: number;

  constructor(port: { list(threadId: string): Promise<T[]> }, threadId: string, intervalMs: number) {
    this.port = port;
    this.threadId = threadId;
    this.intervalMs = intervalMs;
  }

  getSnapshot = (): PolledRowsSnapshot<T> => this.snapshot;

  listenersEmpty = () => this.listeners.size === 0;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    if (this.listeners.size === 1) {
      this.windowFocused = isWindowFocused();
      if (typeof document !== "undefined") document.addEventListener("visibilitychange", this.onVisibilityChange);
      if (typeof window !== "undefined") {
        window.addEventListener("focus", this.onWindowFocus);
        window.addEventListener("blur", this.onWindowBlur);
      }
      this.scheduleNext();
      void this.refresh();
    }
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0) {
        if (typeof document !== "undefined") document.removeEventListener("visibilitychange", this.onVisibilityChange);
        if (typeof window !== "undefined") {
          window.removeEventListener("focus", this.onWindowFocus);
          window.removeEventListener("blur", this.onWindowBlur);
        }
        this.stopTimer();
      }
    };
  };

  resetBackoff = (refreshIfStale = false): void => {
    const wasBackedOff =
      this.unchangedPolls >= IDLE_BACKOFF_AFTER_UNCHANGED ||
      (this.armedDelayMs !== undefined && this.armedDelayMs > this.intervalMs);
    this.unchangedPolls = 0;
    if (this.listeners.size === 0) return;
    this.rearmIfSlowerThanBase();
    if (refreshIfStale && (isPageHidden() || (wasBackedOff && Date.now() - this.lastRefreshAt >= this.intervalMs))) {
      void this.refresh();
    }
  };

  refresh = async (): Promise<void> => {
    this.lastRefreshAt = Date.now();
    const request = ++this.issued;
    const show = () => {
      if (request <= this.shown) return false;
      this.shown = request;
      return true;
    };
    try {
      const rows = await this.port.list(this.threadId);
      if (!Array.isArray(rows)) throw new TypeError("The list answer was not a list");
      if (show()) this.recordSuccess(rows);
    } catch {
      if (show()) {
        this.unchangedPolls = 0;
        this.rearmIfSlowerThanBase();
        this.publish({ ...this.snapshot, failed: true });
      }
    }
  };

  private currentDelayMs(): number {
    if (this.unchangedPolls < IDLE_BACKOFF_AFTER_UNCHANGED) return this.intervalMs;
    const focusedCap = this.intervalMs <= 3000 ? 15_000 : 30_000;
    const cap = this.windowFocused ? focusedCap : focusedCap * 2;
    const shift = Math.min(4, this.unchangedPolls - IDLE_BACKOFF_AFTER_UNCHANGED + 1);
    return Math.min(cap, this.intervalMs * (2 ** shift));
  }

  private tick = () => {
    this.timer = undefined;
    this.armedDelayMs = undefined;
    if (this.listeners.size === 0 || isPageHidden()) return;
    this.scheduleNext();
    void this.refresh();
  };

  private scheduleNext() {
    if (this.timer !== undefined || isPageHidden()) return;
    const delay = this.currentDelayMs();
    this.armedDelayMs = delay;
    this.timer = setTimeout(this.tick, delay);
  }

  private rearmIfSlowerThanBase() {
    if (this.timer === undefined || this.armedDelayMs === undefined || this.armedDelayMs <= this.intervalMs) return;
    this.stopTimer();
    this.scheduleNext();
  }

  private stopTimer() {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.armedDelayMs = undefined;
  }

  private onWindowBlur = () => {
    this.windowFocused = false;
  };

  private onWindowFocus = () => {
    this.windowFocused = true;
    this.resetBackoff(true);
  };

  private onVisibilityChange = () => {
    if (isPageHidden()) {
      this.stopTimer();
      return;
    }
    this.unchangedPolls = 0;
    if (this.timer !== undefined) {
      this.rearmIfSlowerThanBase();
      return;
    }
    this.scheduleNext();
    void this.refresh();
  };

  private recordSuccess(nextRows: T[]) {
    const rows = replaceEqualDeep(this.snapshot.rows, nextRows);
    const changed = rows !== this.snapshot.rows || this.snapshot.failed;
    if (!this.hasFirstResponse) {
      this.hasFirstResponse = true;
      this.unchangedPolls = 0;
      this.rearmIfSlowerThanBase();
    } else if (changed) {
      this.unchangedPolls = 0;
      this.rearmIfSlowerThanBase();
    } else {
      this.unchangedPolls += 1;
    }
    if (!changed) return;
    this.snapshot = { rows, failed: false };
    this.listeners.forEach((listener) => { listener(); });
  }

  private publish(snapshot: PolledRowsSnapshot<T>) {
    const rows = replaceEqualDeep(this.snapshot.rows, snapshot.rows);
    if (rows === this.snapshot.rows && this.snapshot.failed === snapshot.failed) return;
    this.snapshot = { rows, failed: snapshot.failed };
    this.listeners.forEach((listener) => { listener(); });
  }
}

const sourceRowStores = new Map<string, PolledRowsStore<IntegrationResource>>();
const actionRowStores = new Map<string, PolledRowsStore<IntegrationOperation>>();
const deliveryRowStores = new Map<string, PolledRowsStore<IntegrationDelivery>>();

export function notifyIncidentPollingActivity(threadId: string, refreshIfStale = false): void {
  sourceRowStores.get(threadId)?.resetBackoff(refreshIfStale);
  actionRowStores.get(threadId)?.resetBackoff(refreshIfStale);
  deliveryRowStores.get(threadId)?.resetBackoff(refreshIfStale);
}

function useRows<T>(stores: Map<string, PolledRowsStore<T>>, threadId: string, port: { list(threadId: string): Promise<T[]> } | undefined, intervalMs: number) {
  const enabled = port !== undefined && threadId.trim().length > 0;
  const subscribe = useCallback((listener: () => void) => {
    if (!enabled || port === undefined) return () => undefined;
    let store = stores.get(threadId);
    if (store === undefined) {
      store = new PolledRowsStore(port, threadId, intervalMs);
      stores.set(threadId, store);
    }
    const unsubscribe = store.subscribe(listener);
    return () => {
      unsubscribe();
      if (store !== undefined && store.listenersEmpty()) stores.delete(threadId);
    };
  }, [enabled, intervalMs, port, stores, threadId]);
  const getSnapshot = () => enabled ? stores.get(threadId)?.getSnapshot() ?? emptyPolledRows : emptyPolledRows;
  return useSyncExternalStore(subscribe, getSnapshot);
}

function refreshRows<T>(stores: Map<string, PolledRowsStore<T>>, threadId: string): Promise<void> {
  const store = stores.get(threadId);
  if (store === undefined) return Promise.resolve();
  store.resetBackoff(false);
  return store.refresh();
}

export function usePolledResourceRows(threadId: string, port: IntegrationResourcesPort | undefined, intervalMs: number) {
  const snapshot = useRows(sourceRowStores, threadId, port, intervalMs);
  return { ...snapshot, refresh: () => refreshRows(sourceRowStores, threadId) };
}

export function usePolledActionRows(threadId: string, port: IntegrationOperationsPort | undefined, intervalMs: number) {
  const snapshot = useRows(actionRowStores, threadId, port, intervalMs);
  return { ...snapshot, refresh: () => refreshRows(actionRowStores, threadId) };
}

export function usePolledDeliveryRows(threadId: string, port: IntegrationDeliveriesPort | undefined, intervalMs: number) {
  const snapshot = useRows(deliveryRowStores, threadId, port, intervalMs);
  return { ...snapshot, refresh: () => refreshRows(deliveryRowStores, threadId) };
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

interface IntegrationPorts {
  resources?: IntegrationResourcesPort;
  operations?: IntegrationOperationsPort;
  deliveries?: IntegrationDeliveriesPort;
}

function useIntegrationsRailData(threadId: string | null, { resources, operations, deliveries }: IntegrationPorts) {
  const sources = usePolledResourceRows(threadId ?? "", threadId === null ? undefined : resources, 5000);
  const actions = usePolledActionRows(threadId ?? "", threadId === null ? undefined : operations, 2500);
  const deliveryRows = usePolledDeliveryRows(threadId ?? "", threadId === null ? undefined : deliveries, 5000);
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

function RailView({ isOpen, view, onViewChange, onClose, threadId, disabled, resources, operations, deliveries, data }: RailProps & { data: ReturnType<typeof useIntegrationsRailData> }) {
  const { sources, actions, deliveryRows, summary } = data;
  const { t } = useTranslation();
  const baseId = useId();

  const sourceActions = useSourceActions(resources, sources.refresh);
  const tabId = (name: IntegrationsRailView) => `${baseId}-${name}-tab`;
  const panelId = (name: IntegrationsRailView) => `${baseId}-${name}-panel`;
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

  return <OverlayDrawer open={isOpen} onClose={onClose} label={t("incidents.integrationRail.title")} size="md" data-tour="incidents-integrations-rail">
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
  </OverlayDrawer>;
}
