import { expect, it } from "vitest";
import { exportedRunbookActionV1Schema } from "../src/features/runbooks/export.schemas";

it("rejects invalid diagnosis stages", () => {
  expect(exportedRunbookActionV1Schema.safeParse({ type: "diagnosis", title: "Invalid", telemetryConfig: { stage: "unknown" } }).success).toBe(false);
});

it("rejects canonical diagnosis imports without a stage", () => {
  expect(exportedRunbookActionV1Schema.safeParse({ type: "diagnosis", title: "Incomplete" }).success).toBe(false);
});
