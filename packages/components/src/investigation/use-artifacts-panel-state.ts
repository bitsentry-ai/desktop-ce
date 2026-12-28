import { useState } from "react";

/** What the Incident host needs from the Artifacts panel without owning its data. */
export interface ArtifactsPanelSummary {
  /** Sources, runbook results, ticket actions and deliveries together. */
  total: number;
  /** Items that wait for a person: approvals, failed runs, deliveries to review. */
  needYou: number;
  /** Runs and drafts in Runbook results. The first ones of an incident open the panel once. */
  runbookCount: number;
  /** Ticket actions and runbook drafts that await a decision, sorted. The host notices a new one by an ID it has not seen for this incident. */
  pendingIds: string[];
}

export interface ArtifactsPanelState {
  open: boolean;
  summary: ArtifactsPanelSummary;
  toggle(): void;
  close(): void;
}

/**
 * The one open state of the Artifacts panel at the Incident host. Switching incidents starts closed. The panel opens
 * by itself, once, in two cases: when the incident first has runbook results, and when a ticket action or a runbook
 * draft arrives that was not seen before. Polling the same item again, or a panel the engineer dismissed, never
 * reopens it.
 */
export function useArtifactsPanelState({ incidentId, summary }: { incidentId: string | null; summary: ArtifactsPanelSummary }): ArtifactsPanelState {
  const [openIncident, setOpenIncident] = useState<{ incidentId: string | null } | null>(null);
  const [seen, setSeen] = useState({ incidentId, ids: new Set<string>(), openedResults: false });
  const isShown = (state: typeof openIncident) => state !== null && state.incidentId === incidentId;
  const open = isShown(openIncident);
  const toggle = () => { setOpenIncident((state) => (isShown(state) ? null : { incidentId })); };
  const close = () => { setOpenIncident(null); };

  const previous = seen.incidentId === incidentId ? seen : { incidentId, ids: new Set<string>(), openedResults: false };
  const arrived = summary.pendingIds.filter((id) => !previous.ids.has(id));
  const firstResults = summary.runbookCount > 0 && !previous.openedResults;
  if (firstResults || arrived.length > 0) {
    setSeen({ incidentId, ids: new Set([...previous.ids, ...arrived]), openedResults: previous.openedResults || firstResults });
    if (!open) setOpenIncident({ incidentId });
  } else if (seen.incidentId !== incidentId) setSeen(previous);

  return { open, summary, toggle, close };
}
