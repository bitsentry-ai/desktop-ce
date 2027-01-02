import { useMemo } from "react";
import { DEADLINE_LEVELS, needsAction, ticketDeadlineStatus, type DeadlineLevel, type DeadlineStatus, type ConnectorResource } from "@bitsentry-ce/core/features/connectors";
import type { ArtifactsPanelSummary } from "./artifacts-panel-state";
import { useRunbookResults, useRunbookResultsSelection, type IncidentArtifactsMessage } from "./IncidentArtifactsRail";
import { usePolledActionRows, usePolledDeliveryRows, usePolledResourceRows } from "./IncidentConnectorsRail";
import { orderOperations, type ConnectorOperationsPort } from "./ConnectorActionsView";
import { needsReview, orderDeliveries, type ConnectorDeliveriesPort } from "./ConnectorDeliveriesView";
import type { ConnectorResourcesPort } from "./ConnectorSourcesView";
import { useNow } from "../hooks/useNow";

/** Linked tickets with a running L1 or L2 clock: overdue first, then the nearest deadline. */
export function ticketsAwaitingResponse(rows: ConnectorResource[], now: number): Array<{ row: ConnectorResource; level: DeadlineLevel; status: Extract<DeadlineStatus, { kind: "pending" | "overdue" }> }> {
  return rows.flatMap((row) => {
    if (row.resourceType !== "ticket" || row.state.deleted === true) return [];
    const status = ticketDeadlineStatus(row.state, now);
    const level = status === null ? undefined : DEADLINE_LEVELS.find((key) => needsAction(status[key]));
    if (status === null || level === undefined) return [];
    const current = status[level];
    return current.kind === "pending" || current.kind === "overdue" ? [{ row, level, status: current }] : [];
  }).sort((a, b) => Date.parse(a.status.dueAt) - Date.parse(b.status.dueAt));
}

function earliestDeadlineAt(rows: ConnectorResource[]): number | null {
  const dueTimes: number[] = [];
  for (const row of rows) {
    if (row.resourceType !== "ticket" || row.state.deleted === true) continue;
    const status = ticketDeadlineStatus(row.state, 0);
    if (status === null) continue;
    for (const key of DEADLINE_LEVELS) {
      const current = status[key];
      if (current.kind === "pending" || current.kind === "overdue") {
        dueTimes.push(Date.parse(current.dueAt));
      }
    }
  }
  return dueTimes.length === 0 ? null : Math.min(...dueTimes);
}

interface ArtifactSources {
  threadId: string;
  messages: IncidentArtifactsMessage[];
  sessionId?: string | null;
  resources?: ConnectorResourcesPort;
  operations?: ConnectorOperationsPort;
  deliveries?: ConnectorDeliveriesPort;
}

export function useIncidentArtifactsData({ threadId, messages, sessionId, resources, operations, deliveries }: ArtifactSources) {
  const sources = usePolledResourceRows(threadId, resources, 5000);
  const actions = usePolledActionRows(threadId, operations, 2500);
  const deliveryRows = usePolledDeliveryRows(threadId, deliveries, 5000);
  const runbookSelection = useRunbookResultsSelection(threadId);
  const runbookResults = useRunbookResults({ messages, incidentId: threadId, sessionId, selection: runbookSelection });
  const { summary: runbookSummary } = runbookResults;

  const operationRows = useMemo(() => orderOperations(actions.rows), [actions.rows]);
  const deliveryList = orderDeliveries(deliveryRows.rows);
  const pendingOperations = useMemo(() => operationRows.filter((row) => row.status === "proposed"), [operationRows]);
  const reviewDeliveries = deliveryList.filter(needsReview);
  const nextDeadlineAt = useMemo(() => earliestDeadlineAt(sources.rows), [sources.rows]);
  const now = useNow(60_000, nextDeadlineAt);
  const dueTickets = ticketsAwaitingResponse(sources.rows, now);
  const needYou = pendingOperations.length + reviewDeliveries.length + runbookSummary.failedRuns.length + runbookSummary.pendingDrafts.length + dueTickets.length;
  const total = sources.rows.length + runbookSummary.count + operationRows.length + deliveryRows.rows.length;
  const pendingIds = useMemo(
    () => [...pendingOperations.map((row) => `operation:${row.id}`), ...runbookSummary.pendingDrafts.map((draft) => `draft:${draft.proposalId}`)].sort(),
    [pendingOperations, runbookSummary.pendingDrafts],
  );
  const summary = useMemo<ArtifactsPanelSummary>(() => ({ total, needYou, runbookCount: runbookSummary.count, pendingIds }), [needYou, pendingIds, runbookSummary.count, total]);
  return { sources, actions, deliveryRows, runbookResults, operationRows, deliveryList, pendingOperations, reviewDeliveries, dueTickets, now, summary, resources, operations, deliveries };
}
