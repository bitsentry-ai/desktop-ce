// @vitest-environment jsdom

import { cleanup, render, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useRunbookResourceData } from "@bitsentry-ce/components/desktop/runbook/useRunbookResourceData";
import { useIncidentProviderSelection } from "@bitsentry-ce/components/investigation/incidents/useIncidentProviderSelection";
import { useRunbookCatalogFlow } from "@bitsentry-ce/components/desktop/runbook/useRunbookCatalogFlow";
import { useDesktopUpdaterState } from "@bitsentry-ce/components/desktop/useDesktopUpdaterState";
import { DesktopBetaFeedbackPrompts } from "@bitsentry-ce/components/desktop/DesktopBetaFeedbackPrompts";
import * as desktopApiModule from "@bitsentry-ce/components/services/desktop-api";

function Wrapper({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>;
}

async function unusedIpc<T>(): Promise<T> {
  throw new Error("IPC must not be called");
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("startup installers", () => {
  it("requires runbook provider updates", () => {
    expect(() => renderHook(() => useRunbookResourceData({ ipcInvoke: unusedIpc }), { wrapper: Wrapper }).result.current).toThrow("installRunbookProviderUpdates(queryClient) must run at app startup before useRunbookResourceData renders");
  });

  it("requires incident provider updates", () => {
    const client = new QueryClient();
    expect(() => renderHook(() => useIncidentProviderSelection(null, client), { wrapper: Wrapper }).result.current).toThrow("installIncidentProviderUpdates(queryClient) must run at app startup before useIncidentProviderSelection renders");
  });

  it("requires runbook catalog updates", () => {
    expect(() => renderHook(() => useRunbookCatalogFlow({
      activeId: null,
      ipcInvoke: unusedIpc,
      captureDesktopAnalyticsEvent: () => undefined,
      summarizeRunbookForTelemetry: () => ({}),
      navigateToRunbook: () => undefined,
      navigateToRunbooks: () => undefined,
    }), { wrapper: Wrapper }).result.current).toThrow("installRunbookCatalogUpdates(queryClient, onUpdate) must run at app startup before useRunbookCatalogFlow renders");
  });

  it("loads the desktop updater without startup installation", async () => {
    const state = { status: "idle", checkedAt: null };
    vi.spyOn(desktopApiModule, "getDesktopApi").mockReturnValue({ updater: {
      getState: vi.fn().mockResolvedValue(state),
      download: vi.fn(),
      install: vi.fn(),
      onState: vi.fn(() => () => undefined),
    } });
    const { result } = renderHook(() => useDesktopUpdaterState(), { wrapper: Wrapper });
    await waitFor(() => { expect(result.current.state).toEqual(state); });
  });

  it("requires feedback prompt installation", () => {
    expect(() => render(<DesktopBetaFeedbackPrompts />)).toThrow("installDesktopFeedbackPrompts(capture) must run at app startup before DesktopBetaFeedbackPrompts renders");
  });
});
