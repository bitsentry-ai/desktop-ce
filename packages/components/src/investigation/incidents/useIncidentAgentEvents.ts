import { create } from "zustand";
import type { QueryClient } from "@tanstack/react-query";
import { settleInterruptedAgentTurn } from "../../chat/runtimeProjection";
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
import { captureIncidentException, getRecoveredIncidentState, hasDesktopIncidentsApi } from "./incidentDesktopApi";
import { useIncidentListStore } from "./incidentListStore";
import { startDesktopIncidentPersistence } from "./incidentListPersistence";
import { clearLiveText, publishLiveText } from "./liveMessageStore";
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

export function requireIncidentSessions() {
  if (!incidentSessionsInstalled) throw new Error("installIncidentSessions(agent, queryClient) must run at app startup before IncidentsPage renders");
}

function isRestoredIncident(value: unknown): value is RestoredIncident {
  if (typeof value !== "object" || value === null) return false;
  return "sessionId" in value && typeof value.sessionId === "string" && "snapshot" in value && typeof value.snapshot === "object" && value.snapshot !== null;
}

function isSessionRefreshResult(value: unknown): value is SessionRefreshResult {
  if (typeof value !== "object" || value === null) return false;
  return "incidentId" in value && typeof value.incidentId === "string" &&
    "sessionId" in value && typeof value.sessionId === "string" &&
    "snapshot" in value && "missing" in value && typeof value.missing === "boolean" &&
    "state" in value && typeof value.state === "string";
}

function isChatMessage(value: unknown): value is ChatMessage {
  if (typeof value !== "object" || value === null || !("kind" in value)) return false;
  return value.kind === "user" || value.kind === "agent";
}

function isIncidentListResult(value: unknown): value is { incidents: IncidentThread[]; local: boolean } {
  if (typeof value !== "object" || value === null) return false;
  return "incidents" in value && Array.isArray(value.incidents) && "local" in value && typeof value.local === "boolean";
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

function applyMissingSession({ incidentId, data, missingSessions, client, applyIncidentList }: {
  incidentId: string;
  data: SessionRefreshResult;
  missingSessions: Map<string, AgentSessionState>;
  client: QueryClient;
  applyIncidentList: (data: { incidents: IncidentThread[]; local: boolean }) => void;
}) {
  const recovered = getRecoveredIncidentState(data.state);
  missingSessions.set(incidentId, recovered);
  const listResult: unknown = client.getQueryData(["incident-list"]);
  if (isIncidentListResult(listResult)) applyIncidentList(listResult);
  const incident = useIncidentListStore.getState().incidents.find((row) => row.id === incidentId);
  if (incident !== undefined) detachIncidentSession(incidentId, data.sessionId, recovered);
}

function applyQueryData({ key, incidentId, data, missingSessions, client, applyIncidentList }: {
  key: readonly unknown[];
  incidentId: string;
  data: unknown;
  missingSessions: Map<string, AgentSessionState>;
  client: QueryClient;
  applyIncidentList: (data: { incidents: IncidentThread[]; local: boolean }) => void;
}) {
  if (key[0] === "incident-list" && isIncidentListResult(data)) {
    applyIncidentList(data);
    for (const [missingId, state] of missingSessions) {
      const incident = data.incidents.find((row) => row.id === missingId);
      if (incident?.sessionId !== undefined) detachIncidentSession(missingId, incident.sessionId, state);
    }
    return;
  }
  if (key[0] === "incident-messages" && typeof data === "object" && data !== null && "messages" in data && Array.isArray(data.messages) && data.messages.every(isChatMessage)) {
    const messages = data.messages;
    setMessagesMap((previous) => previous[incidentId] === undefined ? { ...previous, [incidentId]: messages } : previous);
    return;
  }
  if (key[0] === "incident-restore-queue" && isRestoredIncident(data)) {
    applyRestoredIncident(incidentId, data);
    return;
  }
  if (key[0] !== "incident-session" || !isSessionRefreshResult(data)) return;
  if (data.missing) {
    applyMissingSession({ incidentId, data, missingSessions, client, applyIncidentList });
    return;
  }
  if (data.snapshot !== null) useIncidentSessionStore.getState().applySnapshot(incidentId, data.snapshot, data.snapshot.sequence, true);
}

/** Connect the incident route to session events and flush its local drafts when the route closes. */
export function installIncidentSessions(agent: AgentServicePort, client: QueryClient) {
  let open = true;
  const missingSessions = new Map<string, AgentSessionState>();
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
  const stopIncidents = useIncidentListStore.subscribe((state, previous) => {
    if (state.incidents === previous.incidents) return;
    writer.schedule();
    if (!pendingEvents.length) return;
    const pending = pendingEvents;
    pendingEvents = [];
    for (const entry of pending) {
      const incident = findIncidentBySession(entry.sessionId);
      if (incident) applySnapshotToIncident(incident.id, entry.snapshot, entry.sequence, false, entry.settling);
      else pendingEvents.push(entry);
    }
  });
  const applyIncidentList = (data: { incidents: IncidentThread[]; local: boolean }) => {
    if (data.local) {
      loadLocalIncidentSession();
      return;
    }
    if (useIncidentListStore.getState().loadedFrom !== "desktop") {
      useIncidentListStore.getState().setAll(data.incidents, "desktop");
      startDesktopIncidentPersistence();
    }
  };
  const stopQueryCache = client.getQueryCache().subscribe((event) => {
    if (event.type !== "updated") return;
    const key = event.query.queryKey;
    const incidentId = key[1];
    if (typeof incidentId !== "string") return;
    const failure = event.query.state.error;
    if (failure !== null) {
      if (key[0] === "incident-restore-queue") captureIncidentException(failure, { operation: "restoreQueue", incidentId });
      else if (key[0] === "incident-session") captureIncidentException(failure, { operation: "refreshIncidentSession", incidentId });
      return;
    }
    applyQueryData({ key, incidentId, data: event.query.state.data, missingSessions, client, applyIncidentList });
  });
  incidentSessionsInstalled = true;
  return () => {
    if (!open) return;
    open = false;
    stopEvents();
    stopIncidents();
    stopMessages();
    stopQueryCache();
    incidentSessionsInstalled = false;
    queueEditor.leave();
    clearLiveText();
    window.removeEventListener("pagehide", writer.flush);
    writer.flush();
    useIncidentSessionStore.setState(useIncidentSessionStore.getInitialState());
  };
}
