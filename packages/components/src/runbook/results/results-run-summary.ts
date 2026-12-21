import type { RunbookExecutionSummaryRecord } from "../../services/contracts";

/**
 * One run as the Results page lists it. `runId` is what the host opens the run by in `/results?id=`: the execution
 * id on the Dashboard, the stored result id on Desktop.
 */
export interface ResultsRunSummary extends RunbookExecutionSummaryRecord {
  runId: string;
}
