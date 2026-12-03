// @vitest-environment jsdom

import { act, cleanup, render, renderHook, waitFor } from "@testing-library/react";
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
  it("renders runbook provider updates without startup installation", () => {
    expect(() => renderHook(() => useRunbookResourceData({ ipcInvoke: unusedIpc }), { wrapper: Wrapper })).not.toThrow();
  });

  it("renders incident provider updates without startup installation", () => {
    expect(() => renderHook(() => useIncidentProviderSelection(null), { wrapper: Wrapper })).not.toThrow();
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

  it("renders feedback prompts without startup installation", () => {
    expect(() => render(<DesktopBetaFeedbackPrompts />)).not.toThrow();
  });

  it("routes feedback prompt impressions through the component analytics prop", () => {
    const capture = vi.fn();
    render(<DesktopBetaFeedbackPrompts captureDesktopAnalyticsEvent={capture} />);

    act(() => {
      window.dispatchEvent(new CustomEvent("bitsentry:runbook-terminal-analytics", { detail: {
        execution_id: "execution-1", runbook_id: "runbook-1", status: "completed", runbook_action_count: 1,
        has_shell_step: true, has_ai_step: false, has_http_step: false, has_plugin_step: false, has_external_source_step: false, run_duration_ms: 100,
      } }));
    });

    expect(capture).toHaveBeenCalledWith("feedback_prompt_shown", expect.objectContaining({ execution_id: "execution-1" }));
  });
});
