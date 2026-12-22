// @vitest-environment jsdom

import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CE_QUERY_KEY_PREFIX } from "@bitsentry-ce/components/services/ceQueryKeyPrefix";
import { installRunbookCatalogUpdates } from "@bitsentry-ce/components/desktop/runbook/useRunbookCatalogFlow";
import { publishRunbookCatalogUpdate } from "@bitsentry-ce/components/desktop/runbook/runbookCatalogUpdates";
import type { RunbookRecord } from "@bitsentry-ce/components/services";

const catalogKey = [CE_QUERY_KEY_PREFIX, "desktop-runbook-catalog"] as const;
const runbook: RunbookRecord = {
  id: "runbook-1", title: "Check disk", description: "", revisionNumber: 1,
  createdAt: "2026-10-01T00:00:00.000Z", updatedAt: "2026-10-01T00:00:00.000Z",
  actions: [],
};

afterEach(() => { localStorage.clear(); });

describe("runbook catalog updates", () => {
  it("updates the active catalog through its installer and stops after cleanup", () => {
    const client = new QueryClient();
    const observer = new QueryObserver<RunbookRecord[]>(client, { queryKey: catalogKey, queryFn: async () => [] });
    const stopObserver = observer.subscribe(() => undefined);
    client.setQueryData(catalogKey, []);
    const onUpdate = vi.fn();
    const stop = installRunbookCatalogUpdates(client, onUpdate);

    publishRunbookCatalogUpdate({ runbook });

    expect(onUpdate).toHaveBeenCalledWith([runbook]);
    expect(client.getQueryData(catalogKey)).toEqual([runbook]);

    // Window storage is empty here, as it is when a save failed.
    const fetched = [runbook, { ...runbook, id: "runbook-2" }];
    publishRunbookCatalogUpdate({ source: "main-refresh", runbooks: fetched });
    expect(client.getQueryData(catalogKey)).toEqual(fetched);

    stop();
    publishRunbookCatalogUpdate({ runbook: { ...runbook, title: "After cleanup" } });

    expect(onUpdate).toHaveBeenCalledTimes(2);
    stopObserver();
  });
});
