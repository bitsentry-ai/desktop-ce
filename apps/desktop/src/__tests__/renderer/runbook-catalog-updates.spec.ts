import { describe, expect, it, vi } from "vitest";
import {
  getRunbookCatalogUpdateSnapshot,
  publishRunbookCatalogUpdate,
  subscribeToRunbookCatalogUpdates,
} from "@bitsentry-ce/components/desktop/runbook/runbookCatalogUpdates";

describe("runbook catalog updates", () => {
  it("publishes snapshots directly and stops notifying after cleanup", () => {
    const listener = vi.fn();
    const stop = subscribeToRunbookCatalogUpdates(listener);
    const previousRevision = getRunbookCatalogUpdateSnapshot().revision;

    publishRunbookCatalogUpdate({ source: "test" });

    expect(listener).toHaveBeenCalledWith({ source: "test", revision: previousRevision + 1 });
    expect(getRunbookCatalogUpdateSnapshot()).toEqual({ source: "test", revision: previousRevision + 1 });

    stop();
    publishRunbookCatalogUpdate({ source: "after-cleanup" });

    expect(listener).toHaveBeenCalledTimes(1);
  });
});
