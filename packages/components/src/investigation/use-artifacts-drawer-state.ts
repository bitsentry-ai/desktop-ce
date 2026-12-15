import { useState } from "react";
import {
  useArtifactsPanelState,
  type ArtifactsPanelState,
  type ArtifactsPanelSummary,
} from "./artifacts-panel-state";

const RUNBOOK_DRAFT_ID_PREFIX = "draft:";
const NO_DRAFTS: ReadonlySet<string> = new Set();

/**
 * The open state of the artifacts drawer. The drawer covers the chat, so it opens by itself only for
 * something the engineer must decide and has not seen: a ticket action that waits for approval, or a runbook draft
 * that arrives while the assistant is working. A draft that is already there when an incident is opened does not
 * open it, because its status reads as waiting until the server answers and the drawer would open on every visit;
 * the Artifacts button still counts it. Runbook results never open the drawer. Dismissing it, switching incidents
 * and the filters behave as in the CE panel state this wraps.
 */
export function useArtifactsDrawerState({
  incidentId,
  summary,
  turnRunning,
}: {
  incidentId: string | null;
  summary: ArtifactsPanelSummary;
  turnRunning: boolean;
}): ArtifactsPanelState {
  const [found, setFound] = useState({ incidentId, drafts: NO_DRAFTS });
  const foundAtRest =
    found.incidentId === incidentId ? found.drafts : NO_DRAFTS;
  const newAtRest = summary.pendingIds.filter(
    (id) =>
      !turnRunning &&
      id.startsWith(RUNBOOK_DRAFT_ID_PREFIX) &&
      !foundAtRest.has(id),
  );
  if (newAtRest.length > 0 || found.incidentId !== incidentId) {
    setFound({
      incidentId,
      drafts: new Set([...foundAtRest, ...newAtRest]),
    });
  }

  const state = useArtifactsPanelState({
    incidentId,
    summary: {
      ...summary,
      runbookCount: 0,
      pendingIds: summary.pendingIds.filter(
        (id) => !foundAtRest.has(id) && !newAtRest.includes(id),
      ),
    },
  });
  return { ...state, summary };
}
