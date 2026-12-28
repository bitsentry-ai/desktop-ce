import { CE_QUERY_KEY_PREFIX } from "../../services/ceQueryKeyPrefix";
import { useMemo, useRef } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { setMessagesMap, useIncidentSessionStore } from "./useIncidentAgentEvents";
import type { ChatMessage } from "../../chat/types";
import { settleInterruptedAgentTurn } from "../../chat/runtimeProjection";
import {
  captureIncidentException,
  hasDesktopIncidentsApi,
  appendDesktopIncidentMessages,
  loadDesktopIncidentMessages,
} from "./incidentDesktopApi";
import { useIncidentListStore } from "./incidentListStore";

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
 * Reads the installer-hydrated incident list and loads each thread's messages when it is opened. Main
 * persists agent output, and `incidentListPersistence` saves desktop metadata; this saves the few message
 * changes the renderer makes itself.
 */
export function useIncidentPersistence(activeId: string | null) {
  const client = useQueryClient();
  const incidents = useIncidentListStore((state) => state.incidents);
  const loadedFrom = useIncidentListStore((state) => state.loadedFrom);
  const local = useIncidentSessionStore((state) => state.local);
  const storedMessagesMap = useIncidentSessionStore((state) => state.messagesMap);
  const isDesktopIncidents = !local && hasDesktopIncidentsApi();
  const desktopHydrated = !isDesktopIncidents || loadedFrom === "desktop";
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
  const messagesMap = useMemo(() => {
    if (activeId !== null && storedMessagesMap[activeId] !== undefined) return storedMessagesMap;
    if (activeId === null || messagesQuery.data === undefined) return storedMessagesMap;
    return { ...storedMessagesMap, [activeId]: messagesQuery.data.messages };
  }, [activeId, messagesQuery.data, storedMessagesMap]);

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
    const queryKey = [CE_QUERY_KEY_PREFIX, "incident-messages", incidentId];
    const loaded = client.getQueryData<HydratedMessages>(queryKey);
    if (loaded === undefined || loaded.before === null || loadingOlderRef.current.has(incidentId)) return;
    const firstId = loaded.messages[0]?.id;
    if (messagesMap[incidentId]?.[0]?.id !== firstId) return;
    const session = useIncidentSessionStore.getState().applySnapshot;
    loadingOlderRef.current.add(incidentId);
    void loadDesktopIncidentMessages(incidentId, loaded.before)
      .then(({ messages: older, before }) => {
        if (useIncidentSessionStore.getState().applySnapshot !== session) return;
        const latest = useIncidentSessionStore.getState().messagesMap[incidentId] ?? messagesMap[incidentId];
        if (latest?.[0]?.id !== firstId) return;
        setMessagesMap((prev) => {
          const current = prev[incidentId] ?? messagesMap[incidentId] ?? [];
          return { ...prev, [incidentId]: [...older, ...current] };
        });
        // The next page starts before this one.
        client.setQueryData<HydratedMessages>(queryKey, { messages: [...older, ...loaded.messages], before });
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
    isDesktopIncidents,
  };
}
