import { CE_QUERY_KEY_PREFIX } from "../../services/ceQueryKeyPrefix";
import { create } from "zustand";
import type { QueryClient } from "@tanstack/react-query";
import { settleInterruptedAgentTurn } from "../../chat/runtimeProjection";
import { invalidateCustomerReportIntake } from "../../chat/useCustomerReportIntake";
import {
  loadIncidents, loadIncidentMessages, loadIncidentTokenUsage, saveIncidentTokenUsage,
  saveIncidents, saveIncidentMessages, LOCAL_SAVE_DEBOUNCE_MS, LOCAL_SAVE_MAX_WAIT_MS,
} from "./incidentStorage";
import type {
  AgentSessionState,
  AgentSnapshotReply,
  AgentThreadSnapshot,
  AgentThreadTokenUsage,
  ChatMessage,
} from "../../chat/types";
import type { AgentServicePort } from "../../services/contracts";
import { createComposerQueueEditor, sameSessionQueue, sessionQueueFromSnapshot, type SessionQueueState } from "../../chat/useComposerQueue";
import {
  applyMessageUpdate,
  getIncidentPreviewFromMessages,
  normalizeIncidentPreview,
  reconcileMessages,
  updateIncidentTokenUsage,
} from "./incidentNormalize";
import { captureIncidentException, getRecoveredIncidentState, hasDesktopIncidentsApi, isMissingAgentSessionError, isMissingIncidentsHandlerError, loadDesktopIncidentMessages } from "./incidentDesktopApi";
import { useIncidentListStore } from "./incidentListStore";
import { installIncidentListReconciliation, loadDesktopIncidentList } from "./incidentListPersistence";
import { clearLiveText, publishLiveText } from "./liveMessageStore";
import { notifyIncidentPollingActivity } from "../IncidentIntegrationsRail";
import type { IncidentThread, SessionMessagesCache } from "./types";

function findIncidentBySession(sessionId: string) {
  return useIncidentListStore.getState().incidents.find((item) => item.sessionId === sessionId);
}

/** A turn settles on a final, error, or cancel event; the preview changes only then, not on every streamed word. */
function isSettlingEvent(event: unknown): boolean {
  if (typeof event !== "object" || event === null) return false;
  const type = (event as { type?: unknown }).type;
  return type === "final" || type === "error" || type === "cancelled";
}

type MessageMap = Record<string, ChatMessage[]>;
type ApplySnapshot = (id: string, snapshot: AgentThreadSnapshot, sequence: number, allowEqual?: boolean, settled?: boolean) => void;

interface IncidentSessionState {
  messagesMap: MessageMap;
  tokenUsage: Record<string, AgentThreadTokenUsage>;
  queues: Record<string, SessionQueueState>;
  queueEditor: ReturnType<typeof createComposerQueueEditor>;
  local: boolean;
  applySnapshot: ApplySnapshot;
}

export const useIncidentSessionStore = create<IncidentSessionState>()(() => ({
  messagesMap: {}, tokenUsage: {}, queues: {}, queueEditor: createComposerQueueEditor(), local: false, applySnapshot: () => undefined,
}));

export function setMessagesMap(update: (current: MessageMap) => MessageMap) {
  const { messagesMap } = useIncidentSessionStore.getState();
  const next = update(messagesMap);
  if (next !== messagesMap) useIncidentSessionStore.setState({ messagesMap: next });
}

function loadLocalIncidentSession() {
  useIncidentListStore.getState().setAll(loadIncidents(), "local");
  useIncidentSessionStore.setState({ local: true, messagesMap: loadIncidentMessages() });
}

function fillMissingPreviews(messages: MessageMap) {
  const { incidents, patch } = useIncidentListStore.getState();
  for (const incident of incidents) {
    if (normalizeIncidentPreview(incident.lastMessagePreview) !== null) continue;
    const preview = getIncidentPreviewFromMessages(messages[incident.id]) ?? normalizeIncidentPreview(incident.prompt);
    if (preview !== null) patch(incident.id, { lastMessagePreview: preview });
  }
}

function localIncidentWriter() {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let since: number | undefined;
  const flush = () => {
    if (since === undefined) return;
    clearTimeout(timer);
    since = undefined;
    saveIncidents(useIncidentListStore.getState().incidents);
    saveIncidentMessages(useIncidentSessionStore.getState().messagesMap);
  };
  const schedule = () => {
    if (!useIncidentSessionStore.getState().local) return;
    clearTimeout(timer);
    const now = Date.now();
    since ??= now;
    timer = setTimeout(flush, Math.min(LOCAL_SAVE_DEBOUNCE_MS, Math.max(0, since + LOCAL_SAVE_MAX_WAIT_MS - now)));
  };
  return { schedule, flush };
}

type RestoredIncident = NonNullable<Awaited<ReturnType<NonNullable<AgentServicePort["restoreQueue"]>>>>;

interface SessionRefreshResult {
  incidentId: string;
  sessionId: string;
  snapshot: AgentSnapshotReply | null;
  missing: boolean;
  state: AgentSessionState;
}

let incidentSessionsInstalled = false;
let flushIncidentSessionWrites: (() => void) | undefined;
let loadInstalledIncidentList: (() => Promise<IncidentThread[]>) | undefined;
const reconciledSessionIds = new Set<string>();
let incidentListFailureCaptured = false;

function resetReconciledSessionIds(): void {
  reconciledSessionIds.clear();
}

export function leaveIncidentSessions(): void {
  useIncidentSessionStore.getState().queueEditor.leave();
  flushIncidentSessionWrites?.();
}

export function requireIncidentSessions() {
  if (!incidentSessionsInstalled || openInstalledIncident === undefined || loadInstalledIncidentList === undefined) throw new Error("installIncidentSessions(agent, queryClient) must run at app startup before IncidentsPage renders");
  return openInstalledIncident;
}

const restoredIncidentIds = new Set<string>();
let openInstalledIncident: ((incidentId: string) => Promise<void>) | undefined;

export async function openIncidentSession(incidentId: string): Promise<void> {
  await requireIncidentSessions()(incidentId);
}

async function loadIncidentSessionList(): Promise<IncidentThread[]> {
  const load = loadInstalledIncidentList ?? loadDesktopIncidentList;
  try {
    const incidents = await load();
    incidentListFailureCaptured = false;
    return incidents;
  } catch (error) {
    if (!isMissingIncidentsHandlerError(error)) {
      console.error("Failed to load incidents from desktop store:", error);
      if (!incidentListFailureCaptured) {
        incidentListFailureCaptured = true;
        captureIncidentException(error, { operation: "loadDesktopIncidents", hasDesktopIncidentsApi: true });
      }
      throw error;
    }
    console.warn("Incidents desktop IPC unavailable, falling back to local storage.");
    incidentListFailureCaptured = false;
    loadLocalIncidentSession();
    return useIncidentListStore.getState().incidents;
  }
}

function detachIncidentSession(incidentId: string, sessionId: string, nextState: AgentSessionState) {
  const store = useIncidentListStore.getState();
  if (!store.incidents.some((row) => row.id === incidentId && row.sessionId === sessionId)) return;
  setMessagesMap((previous) => {
    const messages = previous[incidentId];
    if (messages === undefined) return previous;
    const settled = settleInterruptedAgentTurn(messages, new Date().toISOString());
    return settled === messages ? previous : { ...previous, [incidentId]: settled };
  });
  store.patch(incidentId, { state: nextState, sessionId: undefined });
}

function applyRestoredIncident(incidentId: string, restored: RestoredIncident) {
  const store = useIncidentListStore.getState();
  const incident = store.incidents.find((row) => row.id === incidentId);
  if (incident === undefined) return;
  if (incident.sessionId !== restored.sessionId) store.patch(incidentId, { sessionId: restored.sessionId });
  useIncidentSessionStore.getState().applySnapshot(incidentId, restored.snapshot, restored.snapshot.sequence, true);
}

async function refreshIncidentSession(agent: AgentServicePort, incident: IncidentThread, sessionId: string): Promise<SessionRefreshResult> {
  try {
    const status = await agent.getStatus(sessionId);
    if (status === null) return { incidentId: incident.id, sessionId, snapshot: null, missing: true, state: incident.state };
  } catch (error) {
    if (isMissingAgentSessionError(error)) return { incidentId: incident.id, sessionId, snapshot: null, missing: true, state: incident.state };
    captureIncidentException(error, { operation: "getStatus", source: "active-session-refresh", incidentId: incident.id, sessionId });
    throw error;
  }
  try {
    const snapshot = await agent.getSnapshot(sessionId);
    return { incidentId: incident.id, sessionId, snapshot, missing: false, state: incident.state };
  } catch (error) {
    captureIncidentException(error, { operation: "getSnapshot", source: "active-session-refresh", incidentId: incident.id, sessionId });
    throw error;
  }
}

/** Connect the incident route to session events and flush its local drafts when the route closes. */
export function installIncidentSessions(agent: AgentServicePort, client: QueryClient) {
  let open = true;
  let listRetry: ReturnType<typeof setTimeout> | undefined;
  let listRetryDelay = 3000;
  let listLoadInFlight = false;
  const queueEditor = createComposerQueueEditor();
  let pendingEvents: { sessionId: string; sequence: number; snapshot: AgentThreadSnapshot; settling: boolean }[] = [];
  const sessionMessages = new Map<string, SessionMessagesCache>();
  const pageMessages = new Map<string, ChatMessage[]>();
  const snapshotFetches = new Set<string>();
  const lastAppliedSequence = new Map<string, number>();
  const applySessionMessages = (
    incidentId: string,
    sessionId: string,
    next: SessionMessagesCache,
    threadState: AgentSessionState,
    tokenUsage: AgentThreadTokenUsage | undefined,
    settled: boolean,
    textOnly = false,
  ) => {
    sessionMessages.set(incidentId, next);
    if (!textOnly) {
      clearLiveText(incidentId);
      pageMessages.set(incidentId, next.messages);
      setMessagesMap((prev) =>
        prev[incidentId] === next.messages ? prev : { ...prev, [incidentId]: next.messages },
      );
    }
    if (tokenUsage !== undefined) {
      const previous = useIncidentSessionStore.getState().tokenUsage;
      const updated = updateIncidentTokenUsage(previous, incidentId, tokenUsage);
      if (updated !== previous) {
        useIncidentSessionStore.setState({ tokenUsage: updated });
        saveIncidentTokenUsage(updated);
      }
    }

    const store = useIncidentListStore.getState();
    const incident = store.incidents.find((item) => item.id === incidentId);
    if (incident === undefined) return;
    const preview = settled ? getIncidentPreviewFromMessages(next.messages) : null;
    store.patch(incidentId, {
      state: threadState,
      sessionId: incident.sessionId ?? sessionId,
      ...(preview !== null && { lastMessagePreview: preview }),
    });
  };

  const applySnapshotToIncident: ApplySnapshot = (
    incidentId: string,
    snapshot: AgentThreadSnapshot,
    sequence: number,
    allowEqualSequence = false,
    settlingEvent = false,
  ) => {
    if (!open) return;
    const last = lastAppliedSequence.get(snapshot.sessionId);
    if (last !== undefined && (allowEqualSequence ? sequence < last : sequence <= last)) return;
    const next = reconcileMessages(sessionMessages.get(incidentId), snapshot.messages);
    const settled = settlingEvent || snapshot.threadState !== "RUNNING";
    notifyIncidentPollingActivity(incidentId, settled);
    if (settled) {
      void client.cancelQueries({ queryKey: [CE_QUERY_KEY_PREFIX, "runbook-proposals", incidentId] }).then(() => client.invalidateQueries({ queryKey: [CE_QUERY_KEY_PREFIX, "runbook-proposals", incidentId] }));
      void invalidateCustomerReportIntake(client, incidentId);
    }
    applySessionMessages(incidentId, snapshot.sessionId, next, snapshot.threadState, snapshot.tokenUsage, settled);
    const queue = sessionQueueFromSnapshot(snapshot);
    queueEditor.receive(snapshot.sessionId, queue);
    const queues = useIncidentSessionStore.getState().queues;
    if (!sameSessionQueue(queues[incidentId], queue)) useIncidentSessionStore.setState({ queues: { ...queues, [incidentId]: queue } });
    lastAppliedSequence.set(snapshot.sessionId, sequence);
  };

  const refetchSessionSnapshot = (incidentId: string, sessionId: string) => {
    if (snapshotFetches.has(sessionId)) return;
    snapshotFetches.add(sessionId);
    void agent
      .getSnapshot(sessionId)
      .then((snapshot) => {
        if (snapshot !== null) applySnapshotToIncident(incidentId, snapshot, snapshot.sequence, true);
      })
      .catch((error: unknown) => {
        captureIncidentException(error, { operation: "getSnapshot", source: "stream-resync", incidentId, sessionId });
      })
      .finally(() => {
        snapshotFetches.delete(sessionId);
      });
  };

  useIncidentSessionStore.setState({
    messagesMap: {}, tokenUsage: loadIncidentTokenUsage(), queues: {}, queueEditor, local: false, applySnapshot: applySnapshotToIncident,
  });
  if (!hasDesktopIncidentsApi()) loadLocalIncidentSession();
  const writer = localIncidentWriter();
  flushIncidentSessionWrites = writer.flush;
  const stopMessages = useIncidentSessionStore.subscribe((state, previous) => {
    if (state.messagesMap === previous.messagesMap) return;
    fillMissingPreviews(state.messagesMap);
    writer.schedule();
  });
  fillMissingPreviews(useIncidentSessionStore.getState().messagesMap);
  writer.schedule();
  window.addEventListener("pagehide", writer.flush);
  const stopEvents = agent.onEvent((payload) => {
    const sid = payload.sessionId;
    const incident = findIncidentBySession(sid);
    if (payload.kind === "message") {
      if (!incident) return;
      const last = lastAppliedSequence.get(sid);
      if (last !== undefined && payload.sequence <= last) return;
      const next = applyMessageUpdate(sessionMessages.get(incident.id), payload);
      if (next === null) {
        refetchSessionSnapshot(incident.id, sid);
        return;
      }
      const base = pageMessages.get(incident.id)?.[payload.messageIndex];
      const changed = next.messages[payload.messageIndex];
      const textOnly = base !== undefined && changed !== undefined && publishLiveText(incident.id, base, changed);
      applySessionMessages(incident.id, sid, next, payload.threadState, payload.tokenUsage, false, textOnly);
      notifyIncidentPollingActivity(incident.id);
      lastAppliedSequence.set(sid, payload.sequence);
      return;
    }

    const snapshot = payload.snapshot;
    if (!snapshot) return;
    if (!incident) {
      pendingEvents.push({ sessionId: sid, sequence: payload.sequence, snapshot, settling: isSettlingEvent(payload.event) });
      return;
    }
    applySnapshotToIncident(incident.id, snapshot, payload.sequence, false, isSettlingEvent(payload.event));
  });
  const loadList = async (): Promise<void> => {
    if (!open || listLoadInFlight || !hasDesktopIncidentsApi() || useIncidentSessionStore.getState().local || useIncidentListStore.getState().loadedFrom === "desktop") return;
    listLoadInFlight = true;
    try {
      await loadIncidentSessionList();
      listRetryDelay = 3000;
    } catch {
      const delay = listRetryDelay;
      listRetryDelay = Math.min(60000, delay * 2);
      if (open) listRetry = setTimeout(() => {
        listRetry = undefined;
        void loadList();
      }, delay);
    } finally {
      listLoadInFlight = false;
    }
  };
  const stopIncidents = useIncidentListStore.subscribe((state, previous) => {
    if (state.loadedFrom === "local" && previous.loadedFrom === "desktop") void loadList();
    if (state.incidents === previous.incidents) return;
    writer.schedule();
    if (state.loadedFrom === "local" && previous.loadedFrom !== "local") void reconcileLoadedSessions(state.incidents);
    if (!pendingEvents.length) return;
    const pending = pendingEvents;
    pendingEvents = [];
    for (const entry of pending) {
      const incident = findIncidentBySession(entry.sessionId);
      if (incident) applySnapshotToIncident(incident.id, entry.snapshot, entry.sequence, false, entry.settling);
      else pendingEvents.push(entry);
    }
  });
  const restoreOpenedIncident = async (incident: IncidentThread) => {
    const incidentId = incident.id;
    if (agent.restoreQueue === undefined || restoredIncidentIds.has(incidentId)) return;
    restoredIncidentIds.add(incidentId);
    try {
      const restoreQueue = agent.restoreQueue;
      const restored = await client.fetchQuery({
        queryKey: [CE_QUERY_KEY_PREFIX, "incident-restore-queue", incidentId],
        queryFn: () => restoreQueue(incidentId),
        retry: false,
        networkMode: "always",
        staleTime: Infinity,
      });
      if (restored !== null) applyRestoredIncident(incidentId, restored);
    } catch (error) {
      captureIncidentException(error, { operation: "restoreQueue", incidentId });
    }
  };
  const hydrateOpenedIncident = async (incidentId: string): Promise<void> => {
    if (!hasDesktopIncidentsApi() || useIncidentSessionStore.getState().messagesMap[incidentId] !== undefined) return;
    try {
      const hydrated = await client.fetchQuery({
        queryKey: [CE_QUERY_KEY_PREFIX, "incident-messages", incidentId],
        queryFn: () => loadDesktopIncidentMessages(incidentId),
        retry: false,
        networkMode: "always",
        staleTime: Infinity,
      });
      setMessagesMap((previous) => previous[incidentId] === undefined ? { ...previous, [incidentId]: hydrated.messages } : previous);
    } catch (error) {
      captureIncidentException(error, { operation: "loadDesktopIncidentMessages", incidentId });
    }
  };
  const settleOpenedIncidentIfSessionMissing = (incidentId: string) => {
    const incident = useIncidentListStore.getState().incidents.find((row) => row.id === incidentId);
    if (incident?.sessionId !== undefined) return;
    setMessagesMap((previous) => {
      const messages = previous[incidentId];
      if (messages === undefined) return previous;
      const settled = settleInterruptedAgentTurn(messages, new Date().toISOString());
      return settled === messages ? previous : { ...previous, [incidentId]: settled };
    });
  };
  const refreshReconciledIncident = async (incident: IncidentThread) => {
    const incidentId = incident.id;
    const sessionId = incident.sessionId;
    if (sessionId === undefined) return;
    try {
      const data = await client.fetchQuery({
        queryKey: [CE_QUERY_KEY_PREFIX, "incident-session", incidentId, sessionId],
        queryFn: () => refreshIncidentSession(agent, incident, sessionId),
        retry: false,
        networkMode: "always",
        staleTime: 0,
      });
      if (data.missing) {
        detachIncidentSession(incidentId, sessionId, getRecoveredIncidentState(data.state));
      } else if (data.snapshot !== null) {
        useIncidentSessionStore.getState().applySnapshot(incidentId, data.snapshot, data.snapshot.sequence, true);
      }
    } catch { return null; }
  };
  const reconcileLoadedSessions = async (incidents: IncidentThread[]) => {
    const pending = incidents.filter((row) => row.sessionId !== undefined && !reconciledSessionIds.has(row.sessionId));
    pending.forEach((row) => { if (row.sessionId !== undefined) reconciledSessionIds.add(row.sessionId); });
    await Promise.all(pending.map((row) => refreshReconciledIncident(row)));
  };
  loadInstalledIncidentList = () => loadDesktopIncidentList();
  const stopListReconciliation = installIncidentListReconciliation((incidents) => { void reconcileLoadedSessions(incidents); });
  openInstalledIncident = async (incidentId) => {
    if (!open) return;
    if (hasDesktopIncidentsApi() && useIncidentListStore.getState().loadedFrom !== "desktop") {
      try {
        await loadIncidentSessionList();
      } catch (error) {
        if (!isMissingIncidentsHandlerError(error)) return;
      }
    }
    const incident = useIncidentListStore.getState().incidents.find((row) => row.id === incidentId);
    if (incident !== undefined) {
      await restoreOpenedIncident(incident);
      await hydrateOpenedIncident(incidentId);
      settleOpenedIncidentIfSessionMissing(incidentId);
    }
  };
  incidentSessionsInstalled = true;
  if (hasDesktopIncidentsApi()) void loadList();
  else void reconcileLoadedSessions(useIncidentListStore.getState().incidents);
  return () => {
    if (!open) return;
    open = false;
    if (listRetry !== undefined) clearTimeout(listRetry);
    stopEvents();
    stopListReconciliation();
    stopIncidents();
    stopMessages();
    incidentSessionsInstalled = false;
    openInstalledIncident = undefined;
    loadInstalledIncidentList = undefined;
    queueEditor.leave();
    clearLiveText();
    window.removeEventListener("pagehide", writer.flush);
    writer.flush();
    flushIncidentSessionWrites = undefined;
    resetReconciledSessionIds();
    useIncidentSessionStore.setState(useIncidentSessionStore.getInitialState());
  };
}
