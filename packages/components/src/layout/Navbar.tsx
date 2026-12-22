import { CE_QUERY_KEY_PREFIX } from "../services/ceQueryKeyPrefix";
import { keepPreviousData, QueryClient, useQuery, useQueryClient } from "@tanstack/react-query";
import { useDesktopUpdaterState } from "../desktop/useDesktopUpdaterState";
import type { JsonObject, JsonValue } from '../json.types'
import { jsonValueSchema } from '@bitsentry-ce/core/shared/json'
import { customerReportDisplayText } from "@bitsentry-ce/core/features/plugins";
import React, { useCallback, useState, useSyncExternalStore } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { cn } from "../lib/utils";
import { useAuthSession, useRunbooksService } from "../services/hooks";
import { useBitsentryServices, useRunbookPermissions } from "../services/context";
import { getDesktopApi, type DesktopBitsentryApi, type DesktopUpdaterState } from "../services/desktop-api";
import {
  Archive,
  BookOpen,
  ChevronDown,
  ChevronRight,
  Download,
  FileText,
  PanelLeftClose,
  PanelLeftOpen,
  Plug,
  RefreshCw,
  Settings,
  ShieldAlert,
  Trash2,
} from "lucide-react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { useFormatters, useTranslation } from "@bitsentry-ce/i18n";
import { PaletteSearchButton } from "../shortcuts/PaletteSearchButton";
import { BitSentryLogo } from "./BitSentryLogo";
import { SidebarUsageBar } from "../usage/SidebarUsageBar";
import {
  SidebarCount,
  SidebarEmpty,
  SidebarGroupLabel,
  SidebarHoverButton,
  SidebarMoreLink,
  SidebarRow,
  SidebarRunStatus,
  SidebarSection,
  SidebarStatusDot,
  isNotableRunState,
  shortAge,
  type SidebarRunState,
} from "./SidebarRows";
import { useShallow } from "zustand/react/shallow";
import { useIncidentListStore } from "../investigation/incidents/incidentListStore";
import { loadDesktopIncidentList, refreshDesktopIncidentPreviews } from "../investigation/incidents/incidentListPersistence";
import { hasDesktopIncidentsApi, saveDesktopIncidentThread } from "../investigation/incidents/incidentDesktopApi";
import { normalizeIncidents } from "../investigation/incidents/incidentNormalize";
import { useNow } from "../hooks/useNow";
import { loadIncidents } from "../investigation/incidents/incidentStorage";
import type { IncidentThread } from "../investigation/incidents/types";
import { subscribeToRunbookResultsUpdated } from "../runbook/executionEvents";
import { publishRunbookCatalogUpdate, subscribeToRunbookCatalogUpdates } from "../desktop/runbook/runbookCatalogUpdates";
import {
  loadRunbookNavItems,
  readLocalRunbookNavItems,
  writeLocalRunbookNavItems,
  type RunbookNavItem,
} from "./runbook-nav";
import {
  clearUnseenIncidentOutcome,
  findIncidentsNeedingInput,
  finishedRunOutcome,
  recordUnseenIncidentOutcome,
  resolveIncidentNavStatus,
  subscribeToIncidentAttentionChanged,
  useUnseenIncidentOutcomes,
  type IncidentNavStatus,
} from "./incident-nav-status";

type NavbarAccordionState = { open: Set<string>; autoOpenedPath: string | null };
type NavItem = { icon: React.ElementType; labelKey: string; href: string; desktopOnly?: boolean };
type IncidentNavItem = {
  id: string;
  title: string;
  createdAt: string;
  archived: boolean;
  lastMessagePreview: string | null;
  state: string;
};
type ResultNavItem = { id: string; runbookTitle: string; status: string; startedAt: string; completedAt?: string };
type NavbarServices = ReturnType<typeof useBitsentryServices>;

export type SettingsSectionLink = { labelKey: string; hash: string };

const ACCORDION_PAGES = [
  "/app-settings",
  "/settings",
  "/diagnosis",
  "/incidents",
  "/runbooks",
  "/results",
  "/tickets",
  "/resolution",
  "/profile",
];
const SHOWN_INCIDENT_LIMIT = 5;
const UPDATE_ISLAND_DEBUG_STORAGE_KEY = "bitsentry_debug_update_island";
const NO_LLM_PROVIDER_CONFIGURED_MESSAGE = "No LLM provider configured. Please configure a provider in Settings.";

const INCIDENT_STATUS_LABEL_KEYS: Record<IncidentNavStatus, string> = {
  working: "navigation.navbar.incidentStatus.working",
  "needs-input": "navigation.navbar.incidentStatus.needsInput",
  failed: "navigation.navbar.incidentStatus.failed",
  completed: "navigation.navbar.incidentStatus.completed",
};

const INCIDENT_RUN_STATE: Record<IncidentNavStatus, SidebarRunState> = {
  working: "running",
  "needs-input": "needs-input",
  failed: "failed",
  completed: "done",
};

const RESULT_RUN_STATE_MAP = new Map<string, SidebarRunState>([
  ["running", "running"],
  ["queued", "queued"],
  ["pending", "queued"],
  ["failed", "failed"],
  ["claim_expired", "failed"],
  ["cancelled", "cancelled"],
  ["completed", "completed"],
]);

const RESULT_STATE_LABEL_KEYS: Partial<Record<SidebarRunState, string>> = {
  running: "navigation.navbar.statusRunning",
  queued: "navigation.navbar.statusQueued",
  completed: "navigation.navbar.statusCompleted",
  cancelled: "navigation.navbar.statusCancelled",
  idle: "navigation.navbar.statusIdle",
};

const navbarAccordionState: NavbarAccordionState = { open: new Set<string>(), autoOpenedPath: null };
const incidentNavItemCache = new Map<string, IncidentNavItem>();
let loadNavbarIncidents: ((pathname: string) => void) | undefined;
let navbarInstalled = false;

const desktopApi: DesktopBitsentryApi | undefined = typeof window === "undefined" ? undefined : getDesktopApi();
const isDesktop = desktopApi !== undefined;
const isDesktopMac = isDesktop && desktopApi?.platform?.os === "darwin";

const primaryNav: NavItem[] = [
  { icon: ShieldAlert, labelKey: "navigation.navbar.incidents", href: "/incidents" },
  { icon: BookOpen, labelKey: "navigation.navbar.runbooks", href: "/runbooks" },
  { icon: Plug, labelKey: "navigation.navbar.integrations", href: "/integrations", desktopOnly: true },
  { icon: FileText, labelKey: "navigation.navbar.results", href: "/results" },
];
const visiblePrimary = primaryNav.filter((item) => item.desktopOnly !== true || isDesktop);

function toggleNavbarAccordion(key: string, open: Set<string>, path: string): Set<string> {
  navbarAccordionState.autoOpenedPath = path;
  const next = new Set(open);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  navbarAccordionState.open = next;
  return next;
}

function toIncidentNavItem(incident: IncidentThread): IncidentNavItem {
  const cached = incidentNavItemCache.get(incident.id);
  const archived = incident.archived === true;
  const lastMessagePreview = incident.lastMessagePreview ?? null;
  if (
    cached?.title === incident.title &&
    cached.createdAt === incident.createdAt &&
    cached.archived === archived &&
    cached.lastMessagePreview === lastMessagePreview &&
    cached.state === incident.state
  ) {
    return cached;
  }
  const item = {
    id: incident.id,
    title: incident.title,
    createdAt: incident.createdAt,
    archived,
    lastMessagePreview,
    state: incident.state,
  };
  incidentNavItemCache.set(incident.id, item);
  return item;
}

function selectIncidentNavItems(state: { incidents: IncidentThread[] }): IncidentNavItem[] {
  return state.incidents.map(toIncidentNavItem);
}

function shownIncidentNavItems(incidents: IncidentNavItem[]): IncidentNavItem[] {
  return incidents.filter((incident) => incident.archived !== true).slice(0, SHOWN_INCIDENT_LIMIT);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function normalizeResultNavItems(items: unknown[]): ResultNavItem[] {
  return items.flatMap((item) => {
    if (typeof item !== "object" || item === null) return [];
    const record = item as JsonObject;
    const id = nonEmptyString(record.id) ?? nonEmptyString(record.executionId);
    if (id === undefined) return [];
    const rawTitle = typeof record.runbookTitle === "string" ? record.runbookTitle.trim() : "";
    return [{
      id,
      runbookTitle: rawTitle.length > 0 ? rawTitle : "Runbook Result",
      status: nonEmptyString(record.status) ?? "failed",
      startedAt: nonEmptyString(record.startedAt) ?? new Date().toISOString(),
      completedAt: nonEmptyString(record.completedAt),
    }];
  });
}

function readLocalResultNavItems(): ResultNavItem[] {
  try {
    const raw = localStorage.getItem("bitsentry_results") ?? localStorage.getItem("bitsentry_investigations");
    if (raw === null) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? normalizeResultNavItems(parsed) : [];
  } catch {
    return [];
  }
}

async function loadWebIncidentList(
  services: NavbarServices,
  currentPath: string,
  isCancelled: () => boolean,
): Promise<void> {
  const { loaded, setAll } = useIncidentListStore.getState();
  if (currentPath.startsWith("/incidents")) {
    if (!loaded) setAll(loadIncidents());
    return;
  }
  if (services.incidents === undefined) {
    setAll(loadIncidents());
    return;
  }
  try {
    const response = await services.incidents.listThreads({ limit: 100, includeArchived: true });
    if (!isCancelled()) setAll(normalizeIncidents(response.threads));
  } catch {
    if (!isCancelled()) setAll(loadIncidents());
  }
}

function archiveLocalIncident(incidentId: string, archivedAt: string): void {
  const raw = localStorage.getItem("bitsentry_incidents");
  const parsed: JsonValue = raw === null ? [] : jsonValueSchema.parse(JSON.parse(raw));
  const all: JsonValue[] = Array.isArray(parsed) ? parsed : [];
  const updated = all.map((value) => {
    if (typeof value !== "object" || value === null || Array.isArray(value) || value.id !== incidentId) return value;
    const existingArchivedAt = nonEmptyString(value.archivedAt);
    return { ...value, archived: true, archivedAt: existingArchivedAt ?? archivedAt };
  });
  localStorage.setItem("bitsentry_incidents", JSON.stringify(updated));
}

export function installNavbar(client: QueryClient, services: NavbarServices, onIncidentsReady?: (signal: AbortSignal) => void | Promise<void>) {
  navbarInstalled = true;
  const tourController = new AbortController();
  if (onIncidentsReady !== undefined) void onIncidentsReady(tourController.signal);
  let activeIncidentId: string | null = null;
  const stopOutcomes = useIncidentListStore.subscribe((state, previous) => {
    if (state.incidents === previous.incidents) return;
    const previousStates = new Map(previous.incidents.map((row) => [row.id, row.state]));
    for (const row of state.incidents) {
      if (row.id === activeIncidentId) continue;
      const outcome = finishedRunOutcome(previousStates.get(row.id), row.state);
      if (outcome !== null) recordUnseenIncidentOutcome(row.id, outcome);
    }
  });
  const stopAgent = services.agent?.onEvent((payload) => {
    const threadState = payload.kind === "message" ? payload.threadState : payload.snapshot?.threadState;
    if (threadState === undefined) return;
    const store = useIncidentListStore.getState();
    const incident = store.incidents.find((item) => item.sessionId === payload.sessionId);
    if (incident !== undefined) store.patch(incident.id, { state: threadState });
  });
  const runsChanged = (update: { summaryChanged?: boolean }) => {
    if (update.summaryChanged === false) return;
    client.setQueriesData({ queryKey: [CE_QUERY_KEY_PREFIX, "navbar-results"] }, readLocalResultNavItems());
  };
  const runbooksChanged = () => { client.setQueriesData({ queryKey: [CE_QUERY_KEY_PREFIX, "navbar-runbooks"] }, readLocalRunbookNavItems()); };
  const attentionChanged = () => { void client.invalidateQueries({ queryKey: [CE_QUERY_KEY_PREFIX, "navbar-attention"] }); };
  let loadGeneration = 0;
  const loadIncidents = (pathname: string) => {
    loadGeneration += 1;
    const generation = loadGeneration;
    if (!navbarAccordionState.open.has("/incidents")) return;
    if (isDesktop) {
      if (!hasDesktopIncidentsApi()) return;
      const load = useIncidentListStore.getState().loadedFrom === "desktop" ? refreshDesktopIncidentPreviews() : loadDesktopIncidentList();
      void load.catch((error: unknown) => { console.error("Failed to load incidents for navbar:", error); });
      return;
    }
    void loadWebIncidentList(services, pathname, () => generation !== loadGeneration).catch((error: unknown) => {
      console.error("Failed to load incidents for navbar:", error);
    });
  };
  const stopRunbookCatalogUpdates = subscribeToRunbookCatalogUpdates(runbooksChanged);
  loadNavbarIncidents = loadIncidents;
  const stopResultsUpdates = subscribeToRunbookResultsUpdated(runsChanged);
  const stopAttentionUpdates = subscribeToIncidentAttentionChanged(attentionChanged);
  return {
    navigate(pathname: string, search: string) {
      activeIncidentId = pathname.startsWith("/incidents") ? new URLSearchParams(search).get("id") : null;
      if (activeIncidentId !== null) clearUnseenIncidentOutcome(activeIncidentId);
      if (navbarAccordionState.autoOpenedPath !== pathname) {
        navbarAccordionState.autoOpenedPath = ACCORDION_PAGES.includes(pathname) ? pathname : null;
        if (navbarAccordionState.autoOpenedPath !== null) navbarAccordionState.open = new Set([...navbarAccordionState.open, pathname]);
      }
      loadIncidents(pathname);
    },
    dispose() {
      navbarInstalled = false;
      loadNavbarIncidents = undefined;
      tourController.abort();
      stopAgent?.();
      stopOutcomes();
      stopRunbookCatalogUpdates();
      stopResultsUpdates();
      stopAttentionUpdates();
    },
  };
}

function useNavbarAutoOpenAccordions(
  currentPath: string,
  openAccordions: Set<string>,
  setOpenAccordions: (next: Set<string>) => void,
): void {
  const [autoOpenTarget, setAutoOpenTarget] = useState<string | null>(null);
  if (autoOpenTarget !== currentPath) {
    setAutoOpenTarget(currentPath);
    if (openAccordions !== navbarAccordionState.open) setOpenAccordions(navbarAccordionState.open);
  }
}

function formatIncidentPreview(
  value: string | null | undefined,
  t: ReturnType<typeof useTranslation>["t"],
): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = customerReportDisplayText(value).replace(/\s+/g, " ").trim();
  if (normalized.length === 0) return undefined;
  if (normalized.replace(/^Error:\s*/i, "").trim() === NO_LLM_PROVIDER_CONFIGURED_MESSAGE) {
    return t("common.incidents.noLlmProviderConfigured");
  }
  return normalized;
}

/** What a sidebar list says when it has no rows: nothing yet, or that it could not be loaded. */
function SidebarNoRows({ empty, onRetry }: { empty: string; onRetry: (() => void) | undefined }) {
  const { t } = useTranslation();
  if (onRetry === undefined) return <SidebarEmpty>{empty}</SidebarEmpty>;
  return (
    <SidebarEmpty>
      {t("navigation.navbar.loadFailed")}{" "}
      <button type="button" className="underline" onClick={onRetry}>{t("common.actions.tryAgain")}</button>
    </SidebarEmpty>
  );
}

function IncidentSubNavigation({
  incidents, statuses, search, formatters, t, onArchive, onRetry,
}: {
  incidents: IncidentNavItem[];
  statuses: ReadonlyMap<string, IncidentNavStatus>;
  search: string;
  formatters: ReturnType<typeof useFormatters>;
  t: ReturnType<typeof useTranslation>["t"];
  onArchive: (incidentId: string, shouldNavigate: boolean) => Promise<void>;
  onRetry: (() => void) | undefined;
}) {
  const now = useNow();
  const currentId = new URLSearchParams(search).get("id");
  const active = incidents.filter((incident) => incident.archived !== true);
  const isLiveIncident = (incident: IncidentNavItem) => {
    const status = statuses.get(incident.id);
    return status === "working" || status === "needs-input";
  };
  const live = active.filter(isLiveIncident);
  const rest = shownIncidentNavItems(active.filter((incident) => !isLiveIncident(incident))).slice(0, Math.max(0, SHOWN_INCIDENT_LIMIT - live.length));
  const overflow = active.length - live.length - rest.length;
  const renderRow = (incident: IncidentNavItem) => {
    const status = statuses.get(incident.id) ?? null;
    const state = status === null ? null : INCIDENT_RUN_STATE[status];
    let trailing: React.ReactNode = shortAge(
      incident.createdAt,
      formatters.locale,
      now,
      t("navigation.navbar.justNow"),
    );
    if (state !== null && status !== null) {
      trailing = <SidebarRunStatus state={state} label={t(INCIDENT_STATUS_LABEL_KEYS[status])} />;
    }
    return (
      <SidebarRow
        key={incident.id}
        to={`/incidents?id=${incident.id}`}
        title={incident.title}
        active={currentId === incident.id}
        live={state !== null}
        trailing={trailing}
        meta={formatIncidentPreview(incident.lastMessagePreview, t)}
        hoverAction={
          <SidebarHoverButton
            label={t("common.navbar.archiveIncident")}
            onClick={() => {
              onArchive(incident.id, currentId === incident.id).catch(console.error);
            }}
          >
            <Archive size={12} />
          </SidebarHoverButton>
        }
      />
    );
  };
  return (
    <SidebarSection>
      {live.length > 0 && (
        <>
          <SidebarGroupLabel count={live.length}>{t("navigation.navbar.groupRunning")}</SidebarGroupLabel>
          {live.map(renderRow)}
          {rest.length > 0 && <SidebarGroupLabel>{t("navigation.navbar.groupRecent")}</SidebarGroupLabel>}
        </>
      )}
      {rest.map(renderRow)}
      {overflow > 0 && (
        <SidebarMoreLink
          to="/incidents?view=history"
          label={t("navigation.navbar.viewAll", { count: active.length })}
        />
      )}
      {active.length === 0 && <SidebarNoRows empty={t("navigation.navbar.noIncidentsYet")} onRetry={onRetry} />}
    </SidebarSection>
  );
}

function ResultsSubNavigation({
  results, search, formatters, t,
}: {
  results: ResultNavItem[];
  search: string;
  formatters: ReturnType<typeof useFormatters>;
  t: ReturnType<typeof useTranslation>["t"];
}) {
  const now = useNow();
  const currentId = new URLSearchParams(search).get("id");
  const shown = results.slice(0, SHOWN_INCIDENT_LIMIT);
  const overflow = results.length - shown.length;
  return (
    <SidebarSection>
      {shown.map((result) => {
        const state: SidebarRunState = RESULT_RUN_STATE_MAP.get(result.status) ?? "idle";
        const label = t(RESULT_STATE_LABEL_KEYS[state] ?? "navigation.navbar.statusFailed");
        return (
          <SidebarRow
            key={result.id}
            to={`/results?id=${result.id}`}
            title={result.runbookTitle}
            active={currentId === result.id}
            leading={<SidebarStatusDot state={state} label={label} />}
            live={isNotableRunState(state)}
            trailing={isNotableRunState(state) ? <SidebarRunStatus state={state} label={label} /> : shortAge(result.startedAt, formatters.locale, now, t("navigation.navbar.justNow"))}
          />
        );
      })}
      {overflow > 0 && (
        <SidebarMoreLink
          to="/results?view=history"
          label={t("navigation.navbar.viewAll", { count: results.length })}
        />
      )}
      {shown.length === 0 && <SidebarEmpty>{t("navigation.navbar.noResultsYet")}</SidebarEmpty>}
    </SidebarSection>
  );
}

function RunbookSubNavigation({ runbooks, search, t, onDelete, onRetry }: {
  runbooks: RunbookNavItem[];
  search: string;
  t: ReturnType<typeof useTranslation>["t"];
  onDelete: (runbook: Pick<RunbookNavItem, "id" | "title">) => void;
  onRetry: (() => void) | undefined;
}) {
  const { canWrite } = useRunbookPermissions();
  const currentId = new URLSearchParams(search).get("id");
  const shown = runbooks.slice(0, SHOWN_INCIDENT_LIMIT);
  const overflow = runbooks.length - shown.length;
  return (
    <SidebarSection>
      {shown.map((runbook) => (
        <SidebarRow
          key={runbook.id}
          to={`/runbooks?id=${runbook.id}`}
          title={runbook.title}
          active={currentId === runbook.id}
          trailing={runbook.actions.length > 0 ? <SidebarCount count={runbook.actions.length} label={t("navigation.navbar.actionCount", { count: runbook.actions.length })} /> : undefined}
          hoverAction={canWrite ? <SidebarHoverButton tone="danger" label={t("common.navbar.deleteRunbook")} onClick={() => { onDelete(runbook); }}><Trash2 size={12} /></SidebarHoverButton> : undefined}
        />
      ))}
      {overflow > 0 && (
        <SidebarMoreLink
          to="/runbooks"
          label={t("navigation.navbar.viewAll", { count: runbooks.length })}
        />
      )}
      {runbooks.length === 0 && <SidebarNoRows empty={t("navigation.navbar.noRunbooksYet")} onRetry={onRetry} />}
    </SidebarSection>
  );
}

function readDebugUpdateIslandState(): "available" | "downloaded" | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(UPDATE_ISLAND_DEBUG_STORAGE_KEY)?.trim().toLowerCase();
    return raw === "available" || raw === "downloaded" ? raw : null;
  } catch {
    return null;
  }
}

function subscribeToDebugState(notify: () => void) {
  window.addEventListener("storage", notify);
  window.addEventListener("focus", notify);
  document.addEventListener("visibilitychange", notify);
  return () => {
    window.removeEventListener("storage", notify);
    window.removeEventListener("focus", notify);
    document.removeEventListener("visibilitychange", notify);
  };
}

function UpdateIslandButton() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { state } = useDesktopUpdaterState();
  const [busy, setBusy] = useState(false);
  const debugState = useSyncExternalStore(subscribeToDebugState, readDebugUpdateIslandState, readDebugUpdateIslandState);

  let previewState: DesktopUpdaterState | null = null;
  if (debugState !== null && state?.status !== "available" && state?.status !== "downloaded") {
    previewState = {
      status: debugState,
      availableVersion: t("common.navbar.preview"),
      downloadedVersion: t("common.navbar.preview"),
    };
  }
  const effectiveState = previewState ?? state;
  if (
    effectiveState === null ||
    (effectiveState.status !== "available" && effectiveState.status !== "downloaded")
  ) {
    return null;
  }

  const isDownloaded = effectiveState.status === "downloaded";
  const label = t(isDownloaded ? "common.navbar.restartToUpdate" : "common.navbar.updateAvailable");
  const downloadedDetail = effectiveState.downloadedVersion ?? t("common.navbar.readyToInstall");
  const availableDetail = effectiveState.availableVersion ?? t("common.navbar.downloadNow");
  const detail = isDownloaded ? downloadedDetail : availableDetail;
  const Icon = isDownloaded ? RefreshCw : Download;

  const handleClick = async () => {
    if (busy) return;
    if (previewState !== null) { void navigate("/app-settings#appearance"); return; }
    const api = getDesktopApi()?.updater;
    if (api === undefined) return;
    setBusy(true);
    const runUpdate = async () => {
      if (isDownloaded) await api.install();
      else await api.download();
    };
    await runUpdate().finally(() => { setBusy(false); });
  };

  return (
    <button
      type="button"
      onClick={() => void handleClick()}
      disabled={busy}
      className="mb-2 flex w-full items-center gap-2 rounded-2xl border px-3 py-2.5 text-left shadow-sm transition-colors bs-brand-tint disabled:cursor-default disabled:opacity-70"
    >
      <div className="bs-brand-tint-icon flex h-7 w-7 items-center justify-center rounded-full"><Icon size={12} /></div>
      <div className="min-w-0 flex-1">
        <div className="bs-brand-tint-title truncate text-xs font-medium">{label}</div>
        <div className="bs-brand-tint-subtitle truncate text-xs">{detail}</div>
      </div>
    </button>
  );
}

interface NavbarProps {
  appSettingsExtraSections?: readonly SettingsSectionLink[];
}

function useRailEscapeRef(setRailOpenFor: (path: string | null) => void) {
  return useCallback((rail: HTMLElement | null) => {
    if (rail === null) return;
    const closeOnEscape = (event: KeyboardEvent) => { if (event.key === "Escape") setRailOpenFor(null); };
    const ownerWindow = rail.ownerDocument.defaultView;
    ownerWindow?.addEventListener("keydown", closeOnEscape);
    return () => { ownerWindow?.removeEventListener("keydown", closeOnEscape); };
  }, [setRailOpenFor]);
}

function buildIncidentStatuses(
  shownIncidents: IncidentNavItem[],
  currentIncidentId: string | null,
  needsInput: string[] | undefined,
  unseenOutcomes: Record<string, "completed" | "failed">,
): Map<string, IncidentNavStatus> {
  const incidentStatuses = new Map<string, IncidentNavStatus>();
  for (const incident of shownIncidents) {
    const status = resolveIncidentNavStatus({
      state: incident.state,
      needsInput: needsInput?.includes(incident.id) === true,
      unseenOutcome: incident.id === currentIncidentId ? undefined : unseenOutcomes[incident.id],
    });
    if (status !== null) incidentStatuses.set(incident.id, status);
  }
  return incidentStatuses;
}

async function archiveIncidentNavItem(services: NavbarServices, isDesktop: boolean, incidentId: string): Promise<void> {
  const archivedAt = new Date().toISOString();
  if (services.incidents) {
    await services.incidents.archiveThread(incidentId);
    archiveLocalIncident(incidentId, archivedAt);
  } else if (isDesktop && hasDesktopIncidentsApi()) {
    if (useIncidentListStore.getState().loadedFrom !== "desktop") {
      await saveDesktopIncidentThread({ id: incidentId, archivedAt });
    }
  } else if (!isDesktop) {
    archiveLocalIncident(incidentId, archivedAt);
  } else {
    return;
  }
  useIncidentListStore.getState().archive(incidentId, archivedAt);
}

function getNavHeaderClass(isDesktop: boolean, isDesktopMac: boolean): string {
  if (!isDesktop) return "px-4 pt-4 pb-2.5";
  return cn("drag-region h-12 flex items-center pr-4", isDesktopMac ? "pl-[100px]" : "pl-4");
}

const Navbar: React.FC<NavbarProps> = () => {
  if (!navbarInstalled) throw new Error("installNavbar(queryClient, services) must run at app startup before Navbar renders");
  const { t } = useTranslation();
  const formatters = useFormatters();
  const location = useLocation();
  const railLocation = `${location.pathname}${location.search}`;
  const [railOpenFor, setRailOpenFor] = useState<string | null>(null);
  const railExpanded = railOpenFor === railLocation;
  const setRailExpanded = (open: boolean | ((current: boolean) => boolean)) => {
    const nextOpen = typeof open === "function" ? open(railExpanded) : open;
    setRailOpenFor(nextOpen ? railLocation : null);
  };
  const navRef = useRailEscapeRef(setRailOpenFor);
  const navigate = useNavigate();
  const currentPath = location.pathname;
  const { user } = useAuthSession();
  const runbooks = useRunbooksService();
  const services = useBitsentryServices();

  const [openAccordions, setOpenAccordions] = useState<Set<string>>(() => new Set(navbarAccordionState.open));
  useNavbarAutoOpenAccordions(currentPath, openAccordions, setOpenAccordions);

  const [runbookToDelete, setRunbookToDelete] = useState<{ id: string; title: string } | null>(null);
  const [deleteConfirmText, setDeleteConfirmText] = useState("");
  const [isDeletingRunbook, setIsDeletingRunbook] = useState(false);
  const client = useQueryClient();
  const queryOptions = { retry: false, placeholderData: keepPreviousData, networkMode: "always", refetchOnWindowFocus: false, refetchOnReconnect: false } as const;

  const { data: runbookItems = [], isLoadingError: runbooksFailed, refetch: refetchRunbooks } = useQuery({
    ...queryOptions,
    queryKey: [CE_QUERY_KEY_PREFIX, "navbar-runbooks", currentPath, user?.id, user?.email],
    queryFn: () => loadRunbookNavItems(runbooks).catch((error: unknown) => {
      console.error("Failed to load runbooks for navbar:", error);
      throw error;
    }),
    enabled: openAccordions.has("/runbooks"),
  });

  const handleConfirmDeleteRunbook = async () => {
    if (runbookToDelete === null || deleteConfirmText !== runbookToDelete.title) return;
    setIsDeletingRunbook(true);
    try {
      await runbooks.delete(runbookToDelete.id);
      const nextRunbooks = await runbooks.list();
      writeLocalRunbookNavItems(nextRunbooks);
      client.setQueriesData({ queryKey: [CE_QUERY_KEY_PREFIX, "navbar-runbooks"] }, nextRunbooks);
      if (new URLSearchParams(location.search).get("id") === runbookToDelete.id) void navigate("/runbooks");
      publishRunbookCatalogUpdate({});
      setRunbookToDelete(null);
      setDeleteConfirmText("");
    } catch (error) {
      console.error("Failed to delete runbook from navbar:", error);
    }
    setIsDeletingRunbook(false);
  };

  const investigationIncidents = useIncidentListStore(useShallow(selectIncidentNavItems));
  const incidentsFailed = useIncidentListStore((state) => state.loadError !== null);
  const currentIncidentId =
    currentPath.startsWith("/incidents") ? new URLSearchParams(location.search).get("id") : null;
  const unseenOutcomes = useUnseenIncidentOutcomes();
  const shownIncidents = shownIncidentNavItems(investigationIncidents);
  const settledIncidentIds = shownIncidents
    .filter((incident) => incident.state !== "RUNNING")
    .map((incident) => incident.id)
    .join(",");
  const shownIncidentStates = shownIncidents.map((incident) => incident.state ?? "").join(",");
  const incidentsOpen = openAccordions.has("/incidents");

  const { data: needsInput } = useQuery({
    ...queryOptions,
    queryKey: [CE_QUERY_KEY_PREFIX, "navbar-attention", settledIncidentIds, shownIncidentStates, user?.id],
    queryFn: async () => Array.from(await findIncidentsNeedingInput(settledIncidentIds.split(","), services)),
    enabled: incidentsOpen && settledIncidentIds.length > 0,
  });

  const incidentStatuses = buildIncidentStatuses(shownIncidents, currentIncidentId, needsInput, unseenOutcomes);
  const handleArchiveIncidentNavItem = (incidentId: string) => archiveIncidentNavItem(services, isDesktop, incidentId);

  const { data: resultItems = [] } = useQuery({
    ...queryOptions,
    queryKey: [CE_QUERY_KEY_PREFIX, "navbar-results", currentPath, user?.id],
    enabled: openAccordions.has("/results"),
    queryFn: () => {
      if (isDesktop || currentPath.startsWith("/results")) return readLocalResultNavItems();
      return runbooks.listExecutions({ limit: 100 }).then((response) => normalizeResultNavItems(
        response.executions.map((execution) => ({
          id: execution.executionId,
          runbookTitle: execution.runbookTitle,
          status: execution.status,
          startedAt: execution.startedAt,
          completedAt: execution.completedAt,
        })),
      ), readLocalResultNavItems);
    },
  });

  const toggleAccordion = (key: string) => {
    const opening = !openAccordions.has(key);
    setOpenAccordions(toggleNavbarAccordion(key, openAccordions, currentPath));
    if (opening) loadNavbarIncidents?.(currentPath);
  };

  const navHeaderClass = getNavHeaderClass(isDesktop, isDesktopMac);

  return (
    <nav
      ref={railExpanded ? navRef : undefined}
      className="bs-sidebar nav-rail h-screen w-[17rem] shrink-0 flex flex-col"
      data-expanded={railExpanded ? "true" : undefined}
    >
      <div className={navHeaderClass}>
        <Link to="/" className="bs-sidebar-brand flex items-center gap-2 text-sm font-semibold text-foreground">
          <BitSentryLogo />
          <span className="bs-sidebar-label">{t("navigation.navbar.bitsentry")}</span>
        </Link>
      </div>

      <div className="bs-sidebar-railbar hidden flex-col items-center gap-1.5 pb-2">
        <BitSentryLogo />
        <button
          type="button"
          onClick={() => { setRailExpanded((open) => !open); }}
          aria-expanded={railExpanded}
          aria-label={t(railExpanded ? "navigation.navbar.collapseSidebar" : "navigation.navbar.expandSidebar")}
          title={t(railExpanded ? "navigation.navbar.collapseSidebar" : "navigation.navbar.expandSidebar")}
          className="bs-sidebar-railtoggle flex size-8 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
        >
          {railExpanded ? <PanelLeftClose size={16} /> : <PanelLeftOpen size={16} />}
          {!railExpanded && (
            <span aria-hidden="true" className="bs-sidebar-railtoggle-label hidden">
              {t("navigation.navbar.railRecent")}
            </span>
          )}
        </button>
      </div>

      <div className="px-3 pt-1"><PaletteSearchButton /></div>

      <div className="flex flex-col gap-1 px-3 pt-3 flex-grow overflow-y-auto">
        {visiblePrimary.map((item) => {
          const isIncidents = item.href === "/incidents";
          const isRunbooks = item.href === "/runbooks";
          const isResultsNav = item.href === "/results";
          const hasSubNav = isIncidents || isRunbooks || isResultsNav;
          const isOpen = openAccordions.has(item.href);
          const canShowSubNav = hasSubNav && isOpen;
          const ItemIcon = item.icon;
          const tourKey = item.href.replace(/^\//, "").replace(/\//g, "-") || "home";
          const PrimaryChevron = isOpen ? ChevronDown : ChevronRight;

          return (
            <React.Fragment key={item.href}>
              <Link
                to={item.href}
                data-tour={`nav-${tourKey}`}
                onClick={() => { if (hasSubNav) toggleAccordion(item.href); }}
                title={t(item.labelKey)}
                className={cn("nav-item", currentPath === item.href && "active")}
              >
                <ItemIcon size={16} />
                <span className="bs-sidebar-label flex-1">{t(item.labelKey)}</span>
                {hasSubNav && <PrimaryChevron size={14} className="bs-sidebar-label text-muted-foreground" />}
              </Link>
              {canShowSubNav && isIncidents && (
                <IncidentSubNavigation
                  incidents={investigationIncidents}
                  statuses={incidentStatuses}
                  search={location.search}
                  formatters={formatters}
                  t={t}
                  onArchive={async (incidentId, shouldNavigate) => {
                    await handleArchiveIncidentNavItem(incidentId);
                    if (shouldNavigate) navigate("/incidents");
                  }}
                  onRetry={incidentsFailed ? () => { loadNavbarIncidents?.(currentPath); } : undefined}
                />
              )}
              {canShowSubNav && isRunbooks && (
                <RunbookSubNavigation
                  runbooks={runbookItems}
                  search={location.search}
                  t={t}
                  onDelete={setRunbookToDelete}
                  onRetry={runbooksFailed ? () => { void refetchRunbooks(); } : undefined}
                />
              )}
              {canShowSubNav && isResultsNav && (
                <ResultsSubNavigation
                  results={resultItems}
                  search={location.search}
                  formatters={formatters}
                  t={t}
                />
              )}
            </React.Fragment>
          );
        })}
      </div>

      <div className="border-t border-border px-3 py-2 flex flex-col gap-1">
        {isDesktop && (
          <>
            <UpdateIslandButton />
            <div className="bs-sidebar-footer">
              <Link
                to="/app-settings"
                data-tour="nav-app-settings"
                aria-label={t("navigation.navbar.settings")}
                title={t("navigation.navbar.settings")}
                className={cn("nav-item bs-sidebar-icon-button", currentPath === "/app-settings" && "active")}
              >
                <Settings size={16} aria-hidden="true" />
              </Link>
              <SidebarUsageBar usage={desktopApi?.agentUsage} />
            </div>
          </>
        )}
      </div>

      <AlertDialog
        open={runbookToDelete !== null}
        onOpenChange={(open) => {
          if (!open) {
            setRunbookToDelete(null);
            setDeleteConfirmText("");
          }
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("common.navbar.deleteRunbook")}</AlertDialogTitle>
            <AlertDialogDescription>{t("navigation.navbar.thisActionCannotBeUndone")}</AlertDialogDescription>
          </AlertDialogHeader>
          {runbookToDelete !== null && (
            <div className="space-y-3">
              <p className="text-sm text-muted-foreground">
                {t("navigation.navbar.toDeleteThisRunbookType")}{" "}
                <span className="font-medium text-foreground">{runbookToDelete.title}</span>{" "}
                {t("navigation.navbar.inTheBoxBelow")}
              </p>
              <input
                type="text"
                value={deleteConfirmText}
                onChange={(event) => { setDeleteConfirmText(event.target.value); }}
                placeholder={runbookToDelete.title}
                className="w-full rounded-md border border-border bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-[hsl(var(--destructive)/0.5)] transition-colors"
                autoFocus
                disabled={isDeletingRunbook}
              />
            </div>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={isDeletingRunbook}>{t("common.actions.cancel")}</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => { void handleConfirmDeleteRunbook(); }}
              disabled={isDeletingRunbook || runbookToDelete === null || deleteConfirmText !== runbookToDelete.title}
              className="border border-destructive/30 bg-background text-destructive hover:bg-destructive/10 hover:text-destructive"
            >
              {t(isDeletingRunbook ? "navigation.navbar.deleting" : "common.navbar.deleteRunbook")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </nav>
  );
};

export default Navbar;
