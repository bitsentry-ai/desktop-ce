import type { RunbookAuthoringProposalReview } from "../services/contracts";

/** Translation key for the note under a saved proposal: draft that waits for review, ready to run, or none when the app does not report it. */
export function savedRunbookNoteKey(proposal: RunbookAuthoringProposalReview): string | null {
  if (!proposal.saved) return null;
  if (proposal.savedAs === "draft") return "common.incidents.savedAsDraftNeedsReview";
  if (proposal.savedAs === "runnable") return "common.incidents.savedReadyToRun";
  return null;
}
