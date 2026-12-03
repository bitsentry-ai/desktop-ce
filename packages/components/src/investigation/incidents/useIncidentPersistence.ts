import { CE_QUERY_KEY_PREFIX } from "../../services/ceQueryKeyPrefix";
import { useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { loadIncidentSessionList, setMessagesMap, useIncidentSessionStore } from "./useIncidentAgentEvents";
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
import { loadIncidentMessages, loadIncidents } from "./incidentStorage";

interface IncidentListResult {
  incidents: ReturnType<typeof loadIncidents>;
  local: boolean;
  messagesMap?: ReturnType<typeof loadIncidentMessages>;
}

let incidentListFailureCaptured = false;

async function hydrateIncidentList(): Promise<IncidentListResult> {
  try {
    const incidents = await loadIncidentSessionList();
    incidentListFailureCaptured = false;
    return { incidents, local: false };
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
    const incidents = loadIncidents();
    incidentListFailureCaptured = false;
    useIncidentListStore.getState().setAll(incidents, "local");
    return { incidents, local: true, messagesMap: loadIncidentMessages() };
  }
}

interface HydratedMessages {
  messages: ChatMessage[];
  before: number | null;
}

async function hydrateIncidentMessages(activeId: string | null): Promise<HydratedMessages> {
  if (activeId === null) return { messages: [], before: null };
  const existing = useIncidentSessionStore.getState().messagesMap[activeId];
  if (existing !== undefined) return { messages: existing, before: null };
  const { messages: loaded, before } = await loadDesktopIncidentMessages(activeId);
  const hasSession = useIncidentListStore.getState().incidents.some((incident) => incident.id === activeId && incident.sessionId !== undefined);
  return {
    messages: hasSession ? loaded : settleInterruptedAgentTurn(loaded, new Date().toISOString()),
    before,
  };
}

/**
 * Loads the incident list into the shared store, and each thread's messages when it is opened. Main
 * persists agent output, and `incidentListPersistence` saves desktop metadata; this saves the few message
 * changes the renderer makes itself.
 */
export function useIncidentPersistence(activeId: string | null) {
  const client = useQueryClient();
  const storedIncidents = useIncidentListStore((state) => state.incidents);
  const loadedFrom = useIncidentListStore((state) => state.loadedFrom);
  const local = useIncidentSessionStore((state) => state.local);
  const storedMessagesMap = useIncidentSessionStore((state) => state.messagesMap);
  const listQuery = useQuery({
    staleTime: 0,
    networkMode: "always",
    queryKey: [CE_QUERY_KEY_PREFIX, "incident-list"],
    enabled: local === false && hasDesktopIncidentsApi() && loadedFrom !== "desktop",
    retry: true,
    retryDelay: 3000,
    gcTime: 0,
    queryFn: hydrateIncidentList,
  });
  const localFallback = listQuery.data?.local === true;
  const isDesktopIncidents = !localFallback && !local && hasDesktopIncidentsApi();
  const desktopHydrated = !isDesktopIncidents || loadedFrom === "desktop" || listQuery.data !== undefined;
  const incidents = localFallback || loadedFrom === "desktop" ? storedIncidents : listQuery.data?.incidents ?? storedIncidents;
  const [olderPages, setOlderPages] = useState(() => new Map<string, { before: number; firstId: string | undefined }>());
  const loadingOlderRef = useRef(new Set<string>());
  const messagesQuery = useQuery({
    staleTime: Infinity,
    networkMode: "always",
    queryKey: [CE_QUERY_KEY_PREFIX, "incident-messages", activeId],
    enabled: isDesktopIncidents && desktopHydrated && activeId !== null,
    retry: false,
    queryFn: () => hydrateIncidentMessages(activeId).catch((error: unknown) => {
      console.error("Failed to load incident messages from desktop store:", error);
      captureIncidentException(error, { operation: "loadDesktopIncidentMessages", incidentId: activeId });
      throw error;
    }),
  });
  const before = messagesQuery.data?.before;
  if (messagesQuery.data !== undefined && activeId !== null && before !== null && before !== undefined) {
    const firstId = messagesQuery.data.messages[0]?.id;
    const current = olderPages.get(activeId);
    if (current?.before !== before || current.firstId !== firstId) {
      setOlderPages((previous) => new Map(previous).set(activeId, { before, firstId }));
    }
  }
  const hydratedMessagesMap = listQuery.data?.messagesMap;
  const messagesMap = useMemo(() => {
    const base = hydratedMessagesMap === undefined ? storedMessagesMap : { ...hydratedMessagesMap, ...storedMessagesMap };
    if (activeId !== null && base[activeId] !== undefined) return base;
    if (activeId === null || messagesQuery.data === undefined) return base;
    return { ...base, [activeId]: messagesQuery.data.messages };
  }, [activeId, hydratedMessagesMap, messagesQuery.data, storedMessagesMap]);

  /**
   * Appends messages to a thread no live agent session owns, and saves just
   * those. Main appends after its stored rows, so history the renderer has not
   * loaded is never dropped.
   */
  const appendThreadMessages = (incidentId: string, added: ChatMessage[]) => {
    setMessagesMap((prev) => ({ ...prev, [incidentId]: [...(prev[incidentId] ?? messagesMap[incidentId] ?? []), ...added] }));
    if (!isDesktopIncidents) return;
    void appendDesktopIncidentMessages(incidentId, added).catch((error: unknown) => {
      console.error("Failed to save incident messages to desktop store:", error);
      captureIncidentException(error, { operation: "appendDesktopIncidentMessages", incidentId });
    });
  };

  /** Prepends the page before the oldest loaded message, when there is one. */
  const loadOlderMessages = (incidentId: string) => {
    const cursor = olderPages.get(incidentId);
    if (cursor === undefined || loadingOlderRef.current.has(incidentId)) return;
    const firstId = messagesMap[incidentId]?.[0]?.id;
    if (firstId !== cursor.firstId) return;
    const session = useIncidentSessionStore.getState().applySnapshot;
    loadingOlderRef.current.add(incidentId);
    void loadDesktopIncidentMessages(incidentId, cursor.before)
      .then(({ messages: older, before }) => {
        if (useIncidentSessionStore.getState().applySnapshot !== session) return;
        if (messagesMap[incidentId]?.[0]?.id !== cursor.firstId) return;
        setOlderPages((previous) => {
          const next = new Map(previous);
          if (before === null) next.delete(incidentId);
          else next.set(incidentId, { before, firstId: older[0]?.id });
          return next;
        });
        setMessagesMap((prev) => {
          const current = prev[incidentId] ?? messagesMap[incidentId] ?? [];
          return { ...prev, [incidentId]: [...older, ...current] };
        });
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
