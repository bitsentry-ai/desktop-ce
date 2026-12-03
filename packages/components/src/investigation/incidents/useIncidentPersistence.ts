import { useRef, useState } from "react";
import { QueryClient, useQuery } from "@tanstack/react-query";
import { loadLocalIncidentSession, setMessagesMap, useIncidentSessionStore } from "./useIncidentAgentEvents";
import type { ChatMessage } from "../../chat/types";
import { settleInterruptedAgentTurn } from "../../chat/runtimeProjection";
import {
  captureIncidentException,
  hasDesktopIncidentsApi,
  isMissingIncidentsHandlerError,
  appendDesktopIncidentMessages,
  loadDesktopIncidentMessages,
} from "./incidentDesktopApi";
import { useIncidentListStore } from "./incidentListStore";
import { loadDesktopIncidentList } from "./incidentListPersistence";
const DESKTOP_LIST_RETRY_MS = 3_000;

async function hydrateIncidentList({ signal }: { signal: AbortSignal }) {
  try {
    return await loadDesktopIncidentList();
  } catch (error) {
    if (signal.aborted) throw error;
    if (!isMissingIncidentsHandlerError(error)) {
      console.error("Failed to load incidents from desktop store:", error);
      captureIncidentException(error, { operation: "loadDesktopIncidents", hasDesktopIncidentsApi: true });
      throw error;
    }
    console.warn("Incidents desktop IPC unavailable, falling back to local storage.");
    loadLocalIncidentSession();
    return useIncidentListStore.getState().incidents;
  }
}

async function hydrateIncidentMessages(activeId: string | null, olderPages: Map<string, { before: number; firstId: string | undefined }>, signal: AbortSignal) {
  if (activeId === null) return [];
  const existing = useIncidentSessionStore.getState().messagesMap[activeId];
  if (existing !== undefined) return existing;
  try {
    const { messages: loaded, before } = await loadDesktopIncidentMessages(activeId);
    if (signal.aborted) return loaded;
    if (before !== null) olderPages.set(activeId, { before, firstId: loaded[0]?.id });
    const hasSession = useIncidentListStore.getState().incidents.some((incident) => incident.id === activeId && incident.sessionId !== undefined);
    const messages = hasSession ? loaded : settleInterruptedAgentTurn(loaded, new Date().toISOString());
    setMessagesMap((prev) => prev[activeId] === undefined ? { ...prev, [activeId]: messages } : prev);
    return messages;
  } catch (error) {
    if (!signal.aborted) captureIncidentException(error, { operation: "loadDesktopIncidentMessages", incidentId: activeId });
    throw error;
  }
}

/**
 * Loads the incident list into the shared store, and each thread's messages when it is opened. Main
 * persists agent output, and `incidentListPersistence` saves desktop metadata; this saves the few message
 * changes the renderer makes itself.
 */
export function useIncidentPersistence(activeId: string | null) {
  const [client] = useState(() => new QueryClient());
  const incidents = useIncidentListStore((state) => state.incidents);
  const loadedFrom = useIncidentListStore((state) => state.loadedFrom);
  const local = useIncidentSessionStore((state) => state.local);
  const messagesMap = useIncidentSessionStore((state) => state.messagesMap);
  const isDesktopIncidents = !local && hasDesktopIncidentsApi();
  const desktopHydrated = !isDesktopIncidents || loadedFrom === "desktop";
  const olderPagesRef = useRef(new Map<string, { before: number; firstId: string | undefined }>());
  const loadingOlderRef = useRef(new Set<string>());
  const options = { staleTime: Infinity, networkMode: "always" } as const;

  useQuery({
    ...options,
    queryKey: ["incident-list"],
    enabled: !desktopHydrated,
    retry: true,
    retryDelay: DESKTOP_LIST_RETRY_MS,
    queryFn: hydrateIncidentList,
  }, client);
  useQuery({
    ...options,
    queryKey: ["incident-messages", activeId],
    enabled: isDesktopIncidents && desktopHydrated && activeId !== null,
    retry: false,
    queryFn: ({ signal }) => hydrateIncidentMessages(activeId, olderPagesRef.current, signal),
  }, client);

  /**
   * Appends messages to a thread no live agent session owns, and saves just
   * those. Main appends after its stored rows, so history the renderer has not
   * loaded is never dropped.
   */
  const appendThreadMessages = (incidentId: string, added: ChatMessage[]) => {
    setMessagesMap((prev) => ({ ...prev, [incidentId]: [...(prev[incidentId] ?? []), ...added] }));
    if (!isDesktopIncidents) return;
    void appendDesktopIncidentMessages(incidentId, added).catch((error: unknown) => {
      console.error("Failed to save incident messages to desktop store:", error);
      captureIncidentException(error, { operation: "appendDesktopIncidentMessages", incidentId });
    });
  };

  /** Prepends the page before the oldest loaded message, when there is one. */
  const loadOlderMessages = (incidentId: string) => {
    const cursor = olderPagesRef.current.get(incidentId);
    if (cursor === undefined || loadingOlderRef.current.has(incidentId)) return;
    if (useIncidentSessionStore.getState().messagesMap[incidentId]?.[0]?.id !== cursor.firstId) return;
    const session = useIncidentSessionStore.getState().applySnapshot;
    loadingOlderRef.current.add(incidentId);
    void loadDesktopIncidentMessages(incidentId, cursor.before)
      .then(({ messages: older, before }) => {
        if (useIncidentSessionStore.getState().applySnapshot !== session) return;
        if (useIncidentSessionStore.getState().messagesMap[incidentId]?.[0]?.id !== cursor.firstId) return;
        if (before === null) olderPagesRef.current.delete(incidentId);
        else olderPagesRef.current.set(incidentId, { before, firstId: older[0]?.id });
        setMessagesMap((prev) => (prev[incidentId]?.[0]?.id === cursor.firstId ? { ...prev, [incidentId]: [...older, ...prev[incidentId]] } : prev));
      })
      .catch((error: unknown) => {
        captureIncidentException(error, { operation: "loadOlderIncidentMessages", incidentId });
      })
      .finally(() => {
        loadingOlderRef.current.delete(incidentId);
      });
  };

  return {
    client,
    incidents,
    loadOlderMessages,
    messagesMap,
    appendThreadMessages,
    desktopHydrated,
    isDesktopIncidents,
  };
}
