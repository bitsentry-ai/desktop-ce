import { create } from "zustand";
import {
  loadIncidents, loadIncidentMessages, loadIncidentTokenUsage, saveIncidentTokenUsage,
  saveIncidents, saveIncidentMessages, LOCAL_SAVE_DEBOUNCE_MS, LOCAL_SAVE_MAX_WAIT_MS,
} from "./incidentStorage";
import type {
  AgentSessionState,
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
import { captureIncidentException, hasDesktopIncidentsApi } from "./incidentDesktopApi";
import { useIncidentListStore } from "./incidentListStore";
import { clearLiveText, publishLiveText } from "./liveMessageStore";
import type { SessionMessagesCache } from "./types";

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

export function loadLocalIncidentSession() {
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

/** Connect the incident route to session events and flush its local drafts when the route closes. */
export function installIncidentSessions(agent: AgentServicePort) {
  let open = true;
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
      // The page now holds the latest text, so the row's streamed copy is stale.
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
    // A getSnapshot reply may repeat the sequence of the last payload.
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
      // Unmapped sessions catch up from the next structural snapshot.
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
  return () => {
    if (!open) return;
    open = false;
    stopEvents();
    stopIncidents();
    stopMessages();
    queueEditor.leave();
    clearLiveText();
    window.removeEventListener("pagehide", writer.flush);
    writer.flush();
    useIncidentSessionStore.setState(useIncidentSessionStore.getInitialState());
  };
}
