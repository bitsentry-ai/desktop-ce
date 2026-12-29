import { replaceEqualDeep } from "@tanstack/react-query";
import { useCallback, useId, useMemo, useState, useSyncExternalStore, type ElementType, type KeyboardEvent } from "react";
import { Link2, Plug, Ticket, Webhook, X } from "lucide-react";
import { useTranslation } from "@bitsentry-ce/i18n";
import type { ConnectorOperation, ConnectorResource } from "@bitsentry-ce/core/features/connectors";
import { cn } from "../lib/utils";
import { OverlayDrawer } from "../ui/overlay-drawer";
import { useBitsentryServices } from "../services/context";
import type { CustomerReportIntakeClient } from "../chat/customerReport";
import { connectorErrorKey } from "./connectorErrorKey";
import { ConnectorActionsView, type ConnectorOperationsPort } from "./ConnectorActionsView";
import { ConnectorDeliveriesView, needsReview, type ConnectorDelivery, type ConnectorDeliveriesPort } from "./ConnectorDeliveriesView";
import { ConnectorSourcesView, type ConnectorResourcesPort } from "./ConnectorSourcesView";
import { z } from "zod";

const connectorsRailViewSchema = z.enum([
  "sources",
  "actions",
  "deliveries",
]);

export type ConnectorsRailView = z.infer<typeof connectorsRailViewSchema>;

/** What the Incident host needs from the rail without owning its data: header counts and the requests awaiting approval. */
export interface ConnectorsRailSummary {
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
export interface ConnectorsRailState {
  open: boolean;
  view: ConnectorsRailView;
  summary: ConnectorsRailSummary;
  toggle(view: ConnectorsRailView): void;
  close(): void;
  setView(view: ConnectorsRailView): void;
  data: ReturnType<typeof useConnectorsRailData>;
}

interface RailUiState { incidentId: string | null; open: boolean; view: ConnectorsRailView }
const closedRail = (incidentId: string | null): RailUiState => ({ incidentId, open: false, view: connectorsRailViewSchema.enum.sources });
const forIncident = (state: RailUiState, incidentId: string | null) => (state.incidentId === incidentId ? state : closedRail(incidentId));

/**
 * Coordinates the connectors rail with the Runbook rail at the Incident host: one right panel is visible at a time,
 * switching incidents starts closed, and a proposal that was not seen before opens Ticket actions once, only while no
 * rail is open. Polling the same proposal again, or a rail the engineer dismissed, never reopens it.
 */
export function useConnectorsRailState({ incidentId, runbookRailOpen, closeRunbookRail, resources, operations, deliveries }: {
  incidentId: string | null;
  runbookRailOpen: boolean;
  closeRunbookRail(): void;
} & ConnectorPorts): ConnectorsRailState {
  const [ui, setUi] = useState<RailUiState>(() => closedRail(incidentId));
  const data = useConnectorsRailData(incidentId, { resources, operations, deliveries });
  const { summary } = data;
  const [seenPendingState, setSeenPendingState] = useState<{ incidentId: string | null; ids: Set<string> }>({ incidentId, ids: new Set() });
  const current = forIncident(ui, incidentId);

  if (seenPendingState.incidentId !== incidentId) {
    setSeenPendingState({ incidentId, ids: new Set() });
  }

  const update = useCallback((patch: Partial<Omit<RailUiState, "incidentId">>) => {
    setUi((previous) => ({ ...forIncident(previous, incidentId), ...patch }));
  }, [incidentId]);
  const toggle = (view: ConnectorsRailView) => {
    setUi((previous) => {
      const state = forIncident(previous, incidentId);
      if (state.open && state.view === view) return { ...state, open: false };
      return { ...state, open: true, view };
    });
    closeRunbookRail();
  };
  const close = () => { update({ open: false }); };
  const setView = (view: ConnectorsRailView) => { update({ view }); };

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

type DesktopConnectorConnectorServices = ReturnType<typeof useBitsentryServices>["connectors"];

function buildDesktopConnectorPorts(connectors: DesktopConnectorConnectorServices) {
  let resources: ConnectorResourcesPort | undefined;
  if (connectors?.listResources) {
    resources = { list: connectors.listResources.bind(connectors), select: connectors.selectResource?.bind(connectors), refresh: connectors.refreshResource?.bind(connectors) };
  }
  let operations: ConnectorOperationsPort | undefined;
  if (connectors?.listOperations && connectors.approveOperation && connectors.cancelOperation) {
    operations = {
      currentUserId: connectors.currentUserId, renew: connectors.renewOperation?.bind(connectors), reconcile: connectors.reconcileOperation?.bind(connectors),
      list: connectors.listOperations.bind(connectors), approve: connectors.approveOperation.bind(connectors), cancel: connectors.cancelOperation.bind(connectors),
    };
  }
  let customerReportIntake: CustomerReportIntakeClient | undefined;
  if (connectors?.getCustomerReportIntake && connectors.answerCustomerReportIntake && connectors.dismissCustomerReportIntake) {
    customerReportIntake = {
      latest: connectors.getCustomerReportIntake.bind(connectors), answer: connectors.answerCustomerReportIntake.bind(connectors), dismiss: connectors.dismissCustomerReportIntake.bind(connectors),
    };
  }
  return { resources, operations, customerReportIntake };
}

/** The desktop ports for the rail and the customer report intake, from whichever connector capabilities this client exposes. */
export function useDesktopConnectorPorts(): { resources?: ConnectorResourcesPort; operations?: ConnectorOperationsPort; customerReportIntake?: CustomerReportIntakeClient } {
  const { connectors } = useBitsentryServices();
  return useMemo(() => buildDesktopConnectorPorts(connectors), [connectors]);
}

function CountPill({ count, pending, attention = 0 }: { count: number; pending: number; attention?: number }) {
  const { t } = useTranslation();
  const needYou = "rounded-full bg-primary/10 px-1.5 py-0.5 text-xs font-medium text-primary";
  if (pending > 0) return <span className={needYou}>{t("incidents.connectorRail.pendingShort", { pending })}</span>;
  if (attention > 0) return <span className={needYou}>{t("incidents.connectorRail.attentionShort", { attention })}</span>;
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
export function ConnectorsRailTriggers({ state }: { state: Pick<ConnectorsRailState, "open" | "view" | "toggle"> & { summary: ConnectorsRailSummary } }) {
  const { t } = useTranslation();
  const { summary } = state;
  const sourcesActive = state.open && state.view === "sources";
  const actionsActive = state.open && state.view === "actions";
  const deliveriesActive = state.open && state.view === "deliveries";
  return <>
    {(summary.resourceCount > 0 || sourcesActive) && <RailTrigger active={sourcesActive} icon={Link2} label={t("incidents.connectorRail.sources")}
      title={t("incidents.connectorRail.sourcesSubtitle", { linked: summary.resourceCount, selected: summary.selectedCount })}
      count={summary.resourceCount} pending={0} onClick={() => { state.toggle("sources"); }} />}
    {(summary.operationCount > 0 || actionsActive) && <RailTrigger active={actionsActive} icon={Ticket} label={t("incidents.connectorRail.ticketActions")}
      title={t("incidents.connectorRail.actionsSubtitle", { total: summary.operationCount, pending: summary.pendingCount })}
      count={summary.operationCount} pending={summary.pendingCount} onClick={() => { state.toggle("actions"); }} />}
    {(summary.deliveryCount > 0 || deliveriesActive) && <RailTrigger active={deliveriesActive} icon={Webhook} label={t("incidents.connectorRail.deliveries")}
      title={t("incidents.connectorRail.deliveriesSubtitle", { total: summary.deliveryCount, attention: summary.attentionCount })}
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

const sourceRowStores = new Map<string, PolledRowsStore<ConnectorResource>>();
const actionRowStores = new Map<string, PolledRowsStore<ConnectorOperation>>();
const deliveryRowStores = new Map<string, PolledRowsStore<ConnectorDelivery>>();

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

export function usePolledResourceRows(threadId: string, port: ConnectorResourcesPort | undefined, intervalMs: number) {
  const snapshot = useRows(sourceRowStores, threadId, port, intervalMs);
  return { ...snapshot, refresh: () => refreshRows(sourceRowStores, threadId) };
}

export function usePolledActionRows(threadId: string, port: ConnectorOperationsPort | undefined, intervalMs: number) {
  const snapshot = useRows(actionRowStores, threadId, port, intervalMs);
  return { ...snapshot, refresh: () => refreshRows(actionRowStores, threadId) };
}

export function usePolledDeliveryRows(threadId: string, port: ConnectorDeliveriesPort | undefined, intervalMs: number) {
  const snapshot = useRows(deliveryRowStores, threadId, port, intervalMs);
  return { ...snapshot, refresh: () => refreshRows(deliveryRowStores, threadId) };
}

/** One source action at a time: a select or a refresh. A failure becomes the recovery message for its cause; the next attempt clears it. */
export function useSourceActions(resources: ConnectorResourcesPort | undefined, reload: () => Promise<void>) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    void action().then(reload).catch((failure: unknown) => { setError(connectorErrorKey(failure)); }).finally(() => { setBusy(false); });
  };
  return {
    busy, error,
    select: resources?.select === undefined ? undefined : (resource: ConnectorResource, selected: boolean) => { run(async () => resources.select?.(resource, selected)); },
    refresh: resources?.refresh === undefined ? undefined : (resource: ConnectorResource) => { run(async () => resources.refresh?.(resource)); },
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

interface ConnectorPorts {
  resources?: ConnectorResourcesPort;
  operations?: ConnectorOperationsPort;
  deliveries?: ConnectorDeliveriesPort;
}

function useConnectorsRailData(threadId: string | null, { resources, operations, deliveries }: ConnectorPorts) {
  const sources = usePolledResourceRows(threadId ?? "", threadId === null ? undefined : resources, 5000);
  const actions = usePolledActionRows(threadId ?? "", threadId === null ? undefined : operations, 2500);
  const deliveryRows = usePolledDeliveryRows(threadId ?? "", threadId === null ? undefined : deliveries, 5000);
  const selectedCount = sources.rows.filter((row) => row.selected === true).length;
  const pendingIds = useMemo(() => actions.rows.filter((row) => row.status === "proposed").map((row) => row.id).sort(), [actions.rows]);
  const attentionCount = deliveryRows.rows.filter(needsReview).length;
  const summary = useMemo<ConnectorsRailSummary>(() => ({
    resourceCount: sources.rows.length, selectedCount, operationCount: actions.rows.length, pendingCount: pendingIds.length,
    deliveryCount: deliveryRows.rows.length, attentionCount, pendingIds,
  }), [actions.rows.length, attentionCount, deliveryRows.rows.length, pendingIds, selectedCount, sources.rows.length]);
  return { sources, actions, deliveryRows, summary };
}

type RailProps = Parameters<typeof IncidentConnectorsRail>[0];

export default function IncidentConnectorsRail(props: {
  isOpen: boolean;
  view: ConnectorsRailView;
  onViewChange(view: ConnectorsRailView): void;
  onClose(): void;
  threadId: string;
  disabled: boolean;
  data?: ReturnType<typeof useConnectorsRailData>;
} & ConnectorPorts) {
  if (props.data === undefined) return <StandaloneRail {...props} />;
  return <RailView {...props} data={props.data} />;
}

function StandaloneRail(props: RailProps) {
  const data = useConnectorsRailData(props.threadId, props);
  return <RailView {...props} data={data} />;
}

function RailView({ isOpen, view, onViewChange, onClose, threadId, disabled, resources, operations, deliveries, data }: RailProps & { data: ReturnType<typeof useConnectorsRailData> }) {
  const { sources, actions, deliveryRows, summary } = data;
  const { t } = useTranslation();
  const baseId = useId();

  const sourceActions = useSourceActions(resources, sources.refresh);
  const tabId = (name: ConnectorsRailView) => `${baseId}-${name}-tab`;
  const panelId = (name: ConnectorsRailView) => `${baseId}-${name}-panel`;
  const views: ConnectorsRailView[] = deliveries === undefined ? ["sources", "actions"] : ["sources", "actions", "deliveries"];
  const handleTabListKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    const step = event.key === "ArrowRight" ? 1 : -1;
    const next = views[(views.indexOf(view) + step + views.length) % views.length];
    event.preventDefault();
    onViewChange(next);
    document.getElementById(tabId(next))?.focus();
  };
  const subtitles: Record<ConnectorsRailView, string> = {
    sources: t("incidents.connectorRail.sourcesSubtitle", { linked: summary.resourceCount, selected: summary.selectedCount }),
    actions: t("incidents.connectorRail.actionsSubtitle", { total: summary.operationCount, pending: summary.pendingCount }),
    deliveries: t("incidents.connectorRail.deliveriesSubtitle", { total: summary.deliveryCount, attention: summary.attentionCount }),
  };
  const subtitle = subtitles[view];

  return <OverlayDrawer open={isOpen} onClose={onClose} label={t("incidents.connectorRail.title")} size="md" data-tour="incidents-connectors-rail">
    <div className="flex items-center gap-3 border-b border-border px-4 py-3">
      <div className="flex size-9 items-center justify-center rounded-2xl border border-border bg-muted/20"><Plug size={16} className="text-muted-foreground" aria-hidden="true" /></div>
      <div className="min-w-0 flex-1">
        <div className="text-sm font-semibold">{t("incidents.connectorRail.title")}</div>
        <div className="truncate text-xs text-muted-foreground">{subtitle}</div>
      </div>
      <button type="button" onClick={onClose} aria-label={t("incidents.connectorRail.close")}
        className="flex size-8 items-center justify-center rounded-xl border border-border text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
        <X size={14} />
      </button>
    </div>
    <div role="tablist" aria-label={t("incidents.connectorRail.views")} onKeyDown={handleTabListKeyDown} className="flex gap-1 border-b border-border px-4 py-2">
      <ViewTab id={tabId("sources")} panelId={panelId("sources")} active={view === "sources"} label={t("incidents.connectorRail.sources")} count={summary.resourceCount} pending={0} onSelect={() => { onViewChange("sources"); }} />
      <ViewTab id={tabId("actions")} panelId={panelId("actions")} active={view === "actions"} label={t("incidents.connectorRail.ticketActions")} count={summary.operationCount} pending={summary.pendingCount} onSelect={() => { onViewChange("actions"); }} />
      {deliveries !== undefined && <ViewTab id={tabId("deliveries")} panelId={panelId("deliveries")} active={view === "deliveries"} label={t("incidents.connectorRail.deliveries")} count={summary.deliveryCount} pending={0} attention={summary.attentionCount} onSelect={() => { onViewChange("deliveries"); }} />}
    </div>
    <div role="tabpanel" id={panelId("sources")} aria-labelledby={tabId("sources")} className={cn("min-h-0 flex-1 overflow-y-auto px-4 py-4", view === "sources" ? "block" : "hidden")}>
      <ConnectorSourcesView threadId={threadId} rows={sources.rows} failed={sources.failed} disabled={disabled || sourceActions.busy} onSelect={sourceActions.select} onRefresh={sourceActions.refresh} actionError={sourceActions.error} />
    </div>
    <div role="tabpanel" id={panelId("actions")} aria-labelledby={tabId("actions")} className={cn("min-h-0 flex-1 flex-col", view === "actions" ? "flex" : "hidden")}>
      {operations === undefined && <p className="px-4 py-4 text-sm text-muted-foreground">{t("incidents.connectorRail.noActions")}</p>}
      {operations !== undefined && <ConnectorActionsView threadId={threadId} rows={actions.rows} failed={actions.failed} disabled={disabled} service={operations} onRefresh={actions.refresh} />}
    </div>
    {deliveries !== undefined && <div role="tabpanel" id={panelId("deliveries")} aria-labelledby={tabId("deliveries")} className={cn("min-h-0 flex-1 overflow-y-auto px-4 py-4", view === "deliveries" ? "block" : "hidden")}>
      <ConnectorDeliveriesView threadId={threadId} rows={deliveryRows.rows} failed={deliveryRows.failed} disabled={disabled} service={deliveries} onRefresh={deliveryRows.refresh} />
    </div>}
  </OverlayDrawer>;
}
