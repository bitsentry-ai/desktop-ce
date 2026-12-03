import { useCallback, useState } from "react";
import { z } from "zod";

export const artifactsFilterSchema = z.enum([
  "all",
  "sources",
  "runbooks",
  "actions",
  "deliveries",
]);

export type ArtifactsFilter = z.infer<typeof artifactsFilterSchema>;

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
export const EMPTY_ARTIFACTS_SUMMARY: ArtifactsPanelSummary = { total: 0, needYou: 0, runbookCount: 0, pendingIds: [] };

export interface ArtifactsPanelState {
  open: boolean;
  /** True when the engineer opened the panel; an automatic opening must not move focus away from the chat. */
  openedByUser: boolean;
  filter: ArtifactsFilter;
  summary: ArtifactsPanelSummary;
  toggle(): void;
  close(): void;
  setFilter(filter: ArtifactsFilter): void;
}

interface PanelUiState { incidentId: string | null; open: boolean; openedByUser: boolean; filter: ArtifactsFilter }
const closedPanel = (incidentId: string | null): PanelUiState => ({ incidentId, open: false, openedByUser: false, filter: "all" });
const forIncident = (state: PanelUiState, incidentId: string | null) => (state.incidentId === incidentId ? state : closedPanel(incidentId));

/**
 * The one open state of the Artifacts panel at the Incident host. Switching incidents starts closed. The panel opens
 * by itself, once, in two cases: when the incident first has runbook results, and when a ticket action or a runbook
 * draft arrives that was not seen before. Polling the same item again, or a panel the engineer dismissed, never
 * reopens it. A panel that opens by itself shows everything, so what needs the engineer is at the top.
 */
export function useArtifactsPanelState({ incidentId, summary }: { incidentId: string | null; summary: ArtifactsPanelSummary }): ArtifactsPanelState {
  const [ui, setUi] = useState<PanelUiState>(() => closedPanel(incidentId));
  const [seen, setSeen] = useState({ incidentId, ids: new Set<string>(), openedResults: false });
  const current = forIncident(ui, incidentId);

  const update = useCallback((patch: Partial<Omit<PanelUiState, "incidentId">>) => {
    setUi((previous) => ({ ...forIncident(previous, incidentId), ...patch }));
  }, [incidentId]);
  const toggle = () => {
    setUi((previous) => {
      const state = forIncident(previous, incidentId);
      return state.open ? { ...state, open: false } : { ...state, open: true, openedByUser: true };
    });
  };
  const close = () => { update({ open: false }); };
  const setFilter = (filter: ArtifactsFilter) => { update({ filter }); };

  const previous = seen.incidentId === incidentId ? seen : { incidentId, ids: new Set<string>(), openedResults: false };
  const arrived = summary.pendingIds.filter((id) => !previous.ids.has(id));
  const firstResults = summary.runbookCount > 0 && !previous.openedResults;
  if (firstResults || arrived.length > 0) {
    setSeen({ incidentId, ids: new Set([...previous.ids, ...arrived]), openedResults: previous.openedResults || firstResults });
    if (!current.open) update({ open: true, openedByUser: false, filter: "all" });
  } else if (seen.incidentId !== incidentId) setSeen(previous);

  return { open: current.open, openedByUser: current.openedByUser, filter: current.filter, summary, toggle, close, setFilter };
}
