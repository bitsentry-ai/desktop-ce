import type { AgentServicePort, ConnectorsServicePort } from "../services";
import { z } from "zod";
import { useSyncExternalStore } from "react";

const incidentNavStatusSchema = z.enum([
  "working",
  "needs-input",
  "failed",
  "completed",
]);

/** What an incident row in the sidebar tells the engineer, most urgent first. */
export type IncidentNavStatus = z.infer<typeof incidentNavStatusSchema>;
const incidentRunOutcomeSchema = z.enum([
  "completed",
  "failed",
]);

/** How a run ended, kept until the engineer opens the incident. */
export type IncidentRunOutcome = z.infer<typeof incidentRunOutcomeSchema>;

const attentionListeners = new Set<() => void>();

/** Notifies installed sidebars that an incident's required input may have changed. */
export function notifyIncidentAttentionChanged(): void {
  attentionListeners.forEach((listener) => { listener(); });
}

/** Adds an attention reader until the returned cleanup removes it. */
export function subscribeToIncidentAttentionChanged(listener: () => void): () => void {
  attentionListeners.add(listener);
  return () => { attentionListeners.delete(listener); };
}

const UNSEEN_OUTCOMES_KEY = "bitsentry_incident_unseen_outcomes";

const outcomeListeners = new Set<() => void>();

function subscribeOutcomes(listener: () => void) {
  outcomeListeners.add(listener);
  return () => { outcomeListeners.delete(listener); };
}

function readOutcomeStorage() {
  try {
    return localStorage.getItem(UNSEEN_OUTCOMES_KEY);
  } catch {
    return null;
  }
}

export function useUnseenIncidentOutcomes() {
  return readUnseenIncidentOutcomes(useSyncExternalStore(subscribeOutcomes, readOutcomeStorage, () => null));
}

function readUnseenIncidentOutcomes(value = readOutcomeStorage()) {
  try {
    const parsed: unknown = JSON.parse(value ?? "{}");
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    const outcomes: Record<string, IncidentRunOutcome> = {};
    for (const [incidentId, outcome] of Object.entries(parsed)) {
      const result = incidentRunOutcomeSchema.safeParse(outcome);
      if (result.success) outcomes[incidentId] = result.data;
    }
    return outcomes;
  } catch {
    return {};
  }
}

function writeUnseenIncidentOutcomes(outcomes: Record<string, IncidentRunOutcome>): void {
  try {
    localStorage.setItem(UNSEEN_OUTCOMES_KEY, JSON.stringify(outcomes));
    outcomeListeners.forEach((listener) => listener());
  } catch {
    // Storage can be unavailable (private mode or full quota); persistence is best effort.
  }
}

export function recordUnseenIncidentOutcome(incidentId: string, outcome: IncidentRunOutcome): void {
  writeUnseenIncidentOutcomes({ ...readUnseenIncidentOutcomes(), [incidentId]: outcome });
}

/** Forgets the outcome of an incident the engineer opened. True when there was one. */
export function clearUnseenIncidentOutcome(incidentId: string): boolean {
  const outcomes = readUnseenIncidentOutcomes();
  if (outcomes[incidentId] === undefined) return false;
  writeUnseenIncidentOutcomes(
    Object.fromEntries(Object.entries(outcomes).filter(([id]) => id !== incidentId)),
  );
  return true;
}

/** The outcome of a state change that ends a run. A cancel is the engineer's own doing, so it has none. */
export function finishedRunOutcome(
  previousState: string | undefined,
  nextState: string | undefined,
): IncidentRunOutcome | null {
  if (previousState !== "RUNNING") return null;
  if (nextState === "COMPLETED") return "completed";
  if (nextState === "FAILED") return "failed";
  return null;
}

/**
 * A running agent comes first: unlike a run that waits on an approval, our agent ends its turn before it asks the
 * engineer anything, so a question or draft only matters once the run is over.
 */
export function resolveIncidentNavStatus(input: {
  state: string | undefined;
  needsInput: boolean;
  unseenOutcome: IncidentRunOutcome | undefined;
}): IncidentNavStatus | null {
  if (input.state === "RUNNING") return incidentNavStatusSchema.enum.working;
  if (input.needsInput) return incidentNavStatusSchema.enum["needs-input"];
  return input.unseenOutcome ?? null;
}

/** The incidents with a runbook draft to approve or a customer report question to answer. */
export async function findIncidentsNeedingInput(
  incidentIds: string[],
  ports: {
    agent?: Pick<AgentServicePort, "listRunbookAuthoringProposals">;
    connectors?: Pick<ConnectorsServicePort, "getCustomerReportIntake">;
  },
): Promise<Set<string>> {
  const { agent, connectors } = ports;
  const needsInput = await Promise.all(
    incidentIds.map(async (incidentId) => {
      let pendingDraft = Promise.resolve(false);
      if (agent !== undefined) {
        pendingDraft = agent
          .listRunbookAuthoringProposals({ incidentThreadId: incidentId })
          .then((proposals) => proposals.some(
            (proposal) => proposal.isLatest && proposal.status === "pending_approval",
          ))
          .catch(() => false);
      }
      let openQuestion = Promise.resolve(false);
      if (connectors?.getCustomerReportIntake !== undefined) {
        openQuestion = connectors
          .getCustomerReportIntake(incidentId)
          .then((intake) => intake?.status === "open" && intake.question !== null)
          .catch(() => false);
      }
      const [hasPendingDraft, hasOpenQuestion] = await Promise.all([pendingDraft, openQuestion]);
      return hasPendingDraft || hasOpenQuestion;
    }),
  );
  return new Set(incidentIds.filter((_, index) => needsInput[index]));
}
