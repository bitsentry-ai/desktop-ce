// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useIncidentPersistence } from "@bitsentry-ce/components/investigation/incidents/useIncidentPersistence";
import type { ChatMessage } from "@bitsentry-ce/components/chat/types";
import { useIncidentListStore } from "@bitsentry-ce/components/investigation/incidents/incidentListStore";
import { installIncidentSessions, useIncidentSessionStore } from "@bitsentry-ce/components/investigation/incidents/useIncidentAgentEvents";
import { createAgentServicePort } from "../helpers/createAgentServicePort";
import * as Sentry from "@sentry/react";

const previous: ChatMessage = { id: "previous", kind: "user", text: "Why is the disk full?" };
const failed: ChatMessage = { id: "failed", kind: "agent", iterations: [], activeIterationId: null, toolCalls: [], finalText: null, status: "error", errorMsg: "Send failed" };
let stopSessions: (() => void) | undefined;

beforeEach(() => {
  useIncidentListStore.getState().setAll([], "local");
  useIncidentSessionStore.setState(useIncidentSessionStore.getInitialState());
});

afterEach(() => {
  stopSessions?.();
  stopSessions = undefined;
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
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
    stopSessions = installIncidentSessions(createAgentServicePort(), client);
    const { result } = renderHook(() => useIncidentPersistence("incident-1"), { wrapper });
    await waitFor(() => { expect(result.current.messagesMap["incident-1"]).toHaveLength(1); });

    act(() => { result.current.appendThreadMessages("incident-1", [failed]); });

    expect(result.current.messagesMap["incident-1"]?.map((message) => message.id)).toEqual(["previous", "failed"]);
  });

  it("reads live local-fallback incidents after the initial list load", async () => {
    localStorage.setItem("bitsentry_incidents", JSON.stringify([{ id: "incident-1", title: "Initial", createdAt: "2026-11-17T00:00:00.000Z", prompt: "", state: "IDLE" }]));
    Object.defineProperty(window, "bitsentry", { configurable: true, value: { incidents: {
      list: async () => { throw new Error("No handler registered for 'incidents:list'"); },
      saveThread: async () => undefined,
    } } });
    const client = new QueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
    stopSessions = installIncidentSessions(createAgentServicePort(), client);
    const { result } = renderHook(() => useIncidentPersistence(null), { wrapper });
    await waitFor(() => { expect(result.current.incidents[0]?.title).toBe("Initial"); });

    act(() => { useIncidentListStore.getState().patch("incident-1", { title: "Live update" }); });

    expect(result.current.incidents[0]?.title).toBe("Live update");
  });

  it("backs off transient list failures from three seconds to a minute until one succeeds", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const capture = vi.fn(() => null);
    Sentry.init({ dsn: "https://public@example.com/1", defaultIntegrations: false, beforeSend: capture });
    const list = vi.fn().mockRejectedValueOnce(new Error("busy 1")).mockRejectedValueOnce(new Error("busy 2")).mockRejectedValueOnce(new Error("busy 3")).mockRejectedValueOnce(new Error("busy 4")).mockResolvedValue([{ id: "incident-1", title: "Recovered", createdAt: "2026-11-17T00:00:00.000Z", prompt: "", state: "IDLE", lastMessagePreview: null }]);
    Object.defineProperty(window, "bitsentry", { configurable: true, value: { incidents: { list, saveThread: async () => undefined } } });
    const client = new QueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
    stopSessions = installIncidentSessions(createAgentServicePort(), client);
    const { result } = renderHook(() => useIncidentPersistence(null), { wrapper });

    await act(async () => { await vi.advanceTimersByTimeAsync(46000); });

    expect(list).toHaveBeenCalledTimes(5);
    await waitFor(() => { expect(result.current.incidents[0]?.title).toBe("Recovered"); });
    expect(list).toHaveBeenCalledTimes(5);
    await waitFor(() => { expect(capture).toHaveBeenCalledTimes(1); });

    list.mockRejectedValue(new Error("permanent"));
    act(() => { useIncidentListStore.getState().setAll([], "local"); });
    await act(async () => { await vi.advanceTimersByTimeAsync(6500); });

    await waitFor(() => { expect(capture).toHaveBeenCalledTimes(2); });
  });
});
