import { useIncidentDraftStore } from "./incidentDraftStore";
import { openIncidentSession, useIncidentSessionStore } from "./useIncidentAgentEvents";

export function openIncidentRoute(search: string, previousId: string | null, navigate: (path: string) => void): string | null {
  const query = new URLSearchParams(search);
  const id = query.get("id");
  const opened = previousId !== id;
  if (opened) useIncidentSessionStore.getState().queueEditor.leave();
  if (id !== null && opened) void openIncidentSession(id);
  const prompt = query.get("prompt");
  if (id !== null && prompt !== null) {
    useIncidentDraftStore.getState().setDraft(id, decodeURIComponent(prompt));
    navigate(`/incidents?id=${id}`);
  }
  return id;
}
