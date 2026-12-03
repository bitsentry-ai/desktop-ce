// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useIncidentPersistence } from "@bitsentry-ce/components/investigation/incidents/useIncidentPersistence";
import type { ChatMessage } from "@bitsentry-ce/components/chat/types";
import { useIncidentListStore } from "@bitsentry-ce/components/investigation/incidents/incidentListStore";
import { useIncidentSessionStore } from "@bitsentry-ce/components/investigation/incidents/useIncidentAgentEvents";

const previous: ChatMessage = { id: "previous", kind: "user", text: "Why is the disk full?" };
const failed: ChatMessage = { id: "failed", kind: "agent", iterations: [], activeIterationId: null, toolCalls: [], finalText: null, status: "error", errorMsg: "Send failed" };

beforeEach(() => {
  useIncidentListStore.getState().setAll([], "local");
  useIncidentSessionStore.setState(useIncidentSessionStore.getInitialState());
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  Reflect.deleteProperty(window, "bitsentry");
  useIncidentListStore.getState().setAll([], "local");
  useIncidentSessionStore.setState(useIncidentSessionStore.getInitialState());
});

describe("incident message persistence", () => {
  it("keeps loaded history when a failed send is appended", async () => {
    Object.defineProperty(window, "bitsentry", { configurable: true, value: { incidents: {
      list: async () => [{ id: "incident-1", title: "Disk alert", createdAt: "2026-11-17T00:00:00.000Z", prompt: "", state: "FAILED", lastMessagePreview: null }],
      getThreadMessages: async () => ({ messages: [previous], before: null }),
      appendThreadMessages: async () => undefined,
      saveThread: async () => undefined,
    } } });
    const client = new QueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
    const { result } = renderHook(() => useIncidentPersistence("incident-1"), { wrapper });
    await waitFor(() => { expect(result.current.messagesMap["incident-1"]).toHaveLength(1); });

    act(() => { result.current.appendThreadMessages("incident-1", [failed]); });

    expect(result.current.messagesMap["incident-1"]?.map((message) => message.id)).toEqual(["previous", "failed"]);
  });

  it("retries transient list failures every three seconds until one succeeds", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const list = vi.fn().mockRejectedValueOnce(new Error("busy 1")).mockRejectedValueOnce(new Error("busy 2")).mockRejectedValueOnce(new Error("busy 3")).mockRejectedValueOnce(new Error("busy 4")).mockResolvedValue([{ id: "incident-1", title: "Recovered", createdAt: "2026-11-17T00:00:00.000Z", prompt: "", state: "IDLE", lastMessagePreview: null }]);
    Object.defineProperty(window, "bitsentry", { configurable: true, value: { incidents: { list, saveThread: async () => undefined } } });
    const client = new QueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
    const { result } = renderHook(() => useIncidentPersistence(null), { wrapper });

    await act(async () => { await vi.advanceTimersByTimeAsync(13000); });

    expect(list).toHaveBeenCalledTimes(5);
    await waitFor(() => { expect(result.current.incidents[0]?.title).toBe("Recovered"); });
    expect(list).toHaveBeenCalledTimes(5);
  });
});
