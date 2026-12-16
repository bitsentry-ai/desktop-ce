import { Ban, CheckCircle2, Clock, Hand, Loader2, XCircle } from "lucide-react";
import type { RunbookExecutionSummaryRecord } from "../../services/contracts";
import { RowGlyph } from "../../page/ListParts";

/** The leading tile of a run row: its colour and icon show whether the run failed, is running, waits for approval or finished. */
export function RunStatusGlyph({
  status,
}: {
  status: RunbookExecutionSummaryRecord["status"];
}) {
  switch (status) {
    case "failed":
    case "claim_expired":
      return (
        <RowGlyph tone="danger">
          <XCircle />
        </RowGlyph>
      );
    case "running":
      return (
        <RowGlyph tone="brand">
          <Loader2 className="animate-spin" />
        </RowGlyph>
      );
    case "awaiting_approval":
    case "awaiting_review":
      return (
        <RowGlyph tone="warning">
          <Hand />
        </RowGlyph>
      );
    case "completed":
      return (
        <RowGlyph tone="success">
          <CheckCircle2 />
        </RowGlyph>
      );
    case "cancelled":
      return (
        <RowGlyph>
          <Ban />
        </RowGlyph>
      );
    case "queued":
    case "pending":
      return (
        <RowGlyph>
          <Clock />
        </RowGlyph>
      );
  }
}
