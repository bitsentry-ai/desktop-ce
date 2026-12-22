// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { useRunbookCatalogFlow, installRunbookCatalogUpdates } from "@bitsentry-ce/components/desktop/runbook/useRunbookCatalogFlow";
import type { RunbookRecord } from "@bitsentry-ce/components/services";

const first: RunbookRecord = {
  id: "a",
  title: "First",
  description: "",
  revisionNumber: 1,
  createdAt: "2026-09-06T00:00:00.000Z",
  updatedAt: "2026-09-06T00:00:00.000Z",
  actions: [],
};
const second: RunbookRecord = { ...first, id: "b", title: "Second" };
const options = {
  ipcInvoke: async <T,>() => [first, second] as T,
  captureDesktopAnalyticsEvent: () => {},
  summarizeRunbookForTelemetry: () => ({}),
  navigateToRunbook: () => {},
  navigateToRunbooks: () => {},
};
let client: QueryClient;
let stopCatalog: () => void;

function Wrapper({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

beforeEach(() => {
  client = new QueryClient();
  stopCatalog = installRunbookCatalogUpdates(client, () => undefined);
});

afterEach(() => {
  cleanup();
  stopCatalog();
  localStorage.clear();
});

describe("runbook catalog save races", () => {
  it("adopts an active update before the first draft has initialized", async () => {
    const { result } = renderHook(() => useRunbookCatalogFlow({ ...options, activeId: "a" }), { wrapper: Wrapper });
    expect(result.current.editingRunbook).toBeNull();
    act(() => {
      result.current.replaceRunbook({ ...first, revisionNumber: 2, title: "Loaded update" });
    });
    await waitFor(() => expect(result.current.editingRunbook?.title).toBe("Loaded update"));
  });

  it("keeps the other runbooks when a save finishes before the list has loaded", async () => {
    const { result } = renderHook(() => useRunbookCatalogFlow({ ...options, activeId: "a" }), { wrapper: Wrapper });
    act(() => { result.current.replaceRunbook({ ...first, revisionNumber: 2 }); });
    await waitFor(() => expect(result.current.runbooks.map((runbook) => runbook.id)).toEqual(["a", "b"]));
  });

  it("does not replace the newly selected draft with a previous runbook save", async () => {
    const { result, rerender } = renderHook(
      ({ activeId }) => useRunbookCatalogFlow({ ...options, activeId }),
      { wrapper: Wrapper, initialProps: { activeId: "a" } },
    );
    await waitFor(() => expect(result.current.editingRunbook?.id).toBe("a"));
    const finishOldSave = result.current.replaceRunbook;
    rerender({ activeId: "b" });
    act(() => {
      finishOldSave({ ...first, revisionNumber: 2, title: "Saved first" });
    });
    expect(result.current.editingRunbook?.id).toBe("b");
    await waitFor(() => expect(result.current.runbooks.find((item) => item.id === "a")?.title).toBe("Saved first"));
  });

  it("does not initialize an unmatched route from a previous runbook save", async () => {
    const { result, rerender } = renderHook(
      ({ activeId }) => useRunbookCatalogFlow({ ...options, activeId }),
      { wrapper: Wrapper, initialProps: { activeId: "a" } },
    );
    await waitFor(() => expect(result.current.editingRunbook?.id).toBe("a"));
    const finishOldSave = result.current.replaceRunbook;
    rerender({ activeId: "missing" });
    expect(result.current.editingRunbook).toBeNull();

    act(() => {
      finishOldSave({ ...first, revisionNumber: 2, title: "Saved first" });
    });

    expect(result.current.editingRunbook).toBeNull();
  });

  it("keeps the new runbook's unsaved edits when a previous save finishes", async () => {
    const { result, rerender } = renderHook(
      ({ activeId }) => useRunbookCatalogFlow({ ...options, activeId }),
      { wrapper: Wrapper, initialProps: { activeId: "a" } },
    );
    await waitFor(() => expect(result.current.editingRunbook?.id).toBe("a"));
    const finishOldSave = result.current.replaceRunbook;
    rerender({ activeId: "b" });
    act(() => {
      result.current.setEditingRunbook((prev) =>
        prev === null ? prev : { ...prev, title: "Unsaved b edit" },
      );
    });
    expect(result.current.editingRunbook?.title).toBe("Unsaved b edit");
    act(() => {
      finishOldSave({ ...first, revisionNumber: 2, title: "Saved first" });
    });
    expect(result.current.editingRunbook?.id).toBe("b");
    expect(result.current.editingRunbook?.title).toBe("Unsaved b edit");
  });

  it("ignores an older save response for the same runbook", async () => {
    const { result } = renderHook(() => useRunbookCatalogFlow({ ...options, activeId: "a" }), { wrapper: Wrapper });
    await waitFor(() => expect(result.current.editingRunbook?.id).toBe("a"));
    act(() => {
      result.current.replaceRunbook({
        ...first,
        revisionNumber: 3,
        title: "Newest",
      });
    });
    act(() => {
      result.current.replaceRunbook({
        ...first,
        revisionNumber: 2,
        title: "Old",
      });
    });
    expect(result.current.editingRunbook?.title).toBe("Newest");
    expect(
      result.current.runbooks.find((item) => item.id === "a")?.revisionNumber,
    ).toBe(3);
  });
});
