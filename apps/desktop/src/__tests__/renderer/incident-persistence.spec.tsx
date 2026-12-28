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

  it("loads older messages page by page until the first one", async () => {
    const page = (id: string, before: number | null) => ({ messages: [{ ...previous, id }], before });
    const pages = new Map([[undefined, page("third", 2)], [2, page("second", 1)], [1, page("first", null)]]);
    Object.defineProperty(window, "bitsentry", { configurable: true, value: { incidents: {
      list: async () => [{ id: "incident-1", title: "Disk alert", createdAt: "2026-11-17T00:00:00.000Z", prompt: "", state: "FAILED", lastMessagePreview: null }],
      getThreadMessages: async (_id: string, before?: number) => pages.get(before),
      saveThread: async () => undefined,
    } } });
    const client = new QueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
    stopSessions = installIncidentSessions(createAgentServicePort(), client);
    const { result } = renderHook(() => useIncidentPersistence("incident-1"), { wrapper });
    const ids = () => result.current.messagesMap["incident-1"]?.map((message) => message.id);
    await waitFor(() => { expect(ids()).toEqual(["third"]); });

    act(() => { result.current.loadOlderMessages("incident-1"); });
    await waitFor(() => { expect(ids()).toEqual(["second", "third"]); });
    act(() => { result.current.loadOlderMessages("incident-1"); });
    await waitFor(() => { expect(ids()).toEqual(["first", "second", "third"]); });
  });

  it("saves a changed session id to the desktop store", async () => {
    let stored = { id: "incident-1", title: "Disk alert", createdAt: "2026-11-17T00:00:00.000Z", prompt: "", state: "IDLE", lastMessagePreview: null };
    Object.defineProperty(window, "bitsentry", { configurable: true, value: { incidents: {
      list: async () => [stored],
      saveThread: async (patch: Partial<typeof stored>) => { stored = { ...stored, ...patch }; },
    } } });
    stopSessions = installIncidentSessions(createAgentServicePort(), new QueryClient());
    await waitFor(() => { expect(useIncidentListStore.getState().incidents).toHaveLength(1); });

    act(() => { useIncidentListStore.getState().patch("incident-1", { sessionId: "session-9" }); });

    await waitFor(() => { expect(stored).toMatchObject({ title: "Disk alert", sessionId: "session-9" }); });
  });

  it("shows the incident list after its first reads failed", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const answers = [new Error("busy 1"), new Error("busy 2")];
    const list = async () => {
      const failure = answers.shift();
      if (failure !== undefined) throw failure;
      return [{ id: "incident-1", title: "Recovered", createdAt: "2026-11-17T00:00:00.000Z", prompt: "", state: "IDLE", lastMessagePreview: null }];
    };
    Object.defineProperty(window, "bitsentry", { configurable: true, value: { incidents: { list, saveThread: async () => undefined } } });
    const client = new QueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
    stopSessions = installIncidentSessions(createAgentServicePort(), client);
    const { result } = renderHook(() => useIncidentPersistence(null), { wrapper });

    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });

    await waitFor(() => { expect(result.current.incidents[0]?.title).toBe("Recovered"); });
  });
});
