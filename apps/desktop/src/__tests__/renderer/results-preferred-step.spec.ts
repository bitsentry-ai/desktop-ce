import { describe, expect, it } from "vitest";
import { getPreferredStepActionId } from "@bitsentry-ce/components/runbook/results/get-preferred-step-action-id";

describe("getPreferredStepActionId", () => {
  it("opens a finished run on its last step with output", () => {
    expect(
      getPreferredStepActionId([
        { actionId: "a", status: "completed", output: "first" },
        { actionId: "b", status: "completed", output: "final" },
        { actionId: "c", status: "completed", output: "" },
      ]),
    ).toBe("b");
  });

  it("falls back to the last completed step when none has output", () => {
    expect(
      getPreferredStepActionId([
        { actionId: "a", status: "completed" },
        { actionId: "b", status: "completed" },
        { actionId: "c", status: "skipped" },
      ]),
    ).toBe("b");
  });

  it("opens on the step that needs attention before any finished step", () => {
    expect(
      getPreferredStepActionId([
        { actionId: "a", status: "completed", output: "ok" },
        { actionId: "b", status: "failed" },
        { actionId: "c", status: "awaiting_approval" },
      ]),
    ).toBe("c");
    expect(
      getPreferredStepActionId([
        { actionId: "a", status: "completed", output: "ok" },
        { actionId: "b", status: "failed" },
      ]),
    ).toBe("b");
  });

  it("opens a failed run on the failed step, not a later step that never ran", () => {
    expect(
      getPreferredStepActionId([
        { actionId: "a", status: "completed", output: "ok" },
        { actionId: "b", status: "failed" },
        { actionId: "c", status: "pending" },
        { actionId: "d", status: "pending" },
      ]),
    ).toBe("b");
  });

  it("returns null for a run without steps", () => {
    expect(getPreferredStepActionId([])).toBeNull();
  });
});
