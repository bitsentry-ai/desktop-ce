// @vitest-environment jsdom

import { QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { installIncidentSessions, openIncidentSession } from "@bitsentry-ce/components/investigation/incidents/useIncidentAgentEvents";
import { createAgentServicePort } from "../helpers/createAgentServicePort";
import type { AgentSessionStatus } from "@bitsentry-ce/components/services/contracts";

let stop: (() => void) | undefined;

afterEach(() => {
  stop?.();
  stop = undefined;
  localStorage.clear();
});

describe("opening an incident session", () => {
  it("restores the queue once per app run and refreshes the opened session", async () => {
    localStorage.setItem("bitsentry_incidents", JSON.stringify([{ id: "incident-1", title: "Incident", createdAt: "2026-10-01T00:00:00.000Z", prompt: "Check", state: "RUNNING", sessionId: "session-1" }]));
    const restoreQueue = vi.fn(async () => null);
    const getStatus = vi.fn(async (): Promise<AgentSessionStatus> => ({ sessionId: "session-1", state: "RUNNING", startedAt: "2026-10-01T00:00:00.000Z", currentToolCallId: null }));
    const agent = createAgentServicePort({ restoreQueue, getStatus });
    stop = installIncidentSessions(agent, new QueryClient());

    await openIncidentSession("incident-1");
    await openIncidentSession("incident-1");

    expect(restoreQueue).toHaveBeenCalledTimes(1);
    expect(getStatus).toHaveBeenCalledTimes(1);
    expect(getStatus).toHaveBeenCalledWith("session-1");
  });

  it("reconciles when the list loads without opening and not again on a second open", async () => {
    localStorage.setItem("bitsentry_incidents", JSON.stringify([
      { id: "incident-1", title: "First", createdAt: "2026-10-01T00:00:00.000Z", prompt: "Check", state: "RUNNING", sessionId: "session-list-1" },
      { id: "incident-2", title: "Second", createdAt: "2026-10-01T00:00:00.000Z", prompt: "Check", state: "RUNNING", sessionId: "session-list-2" },
    ]));
    const getStatus = vi.fn(async () => null);
    const agent = createAgentServicePort({ getStatus });
    stop = installIncidentSessions(agent, new QueryClient());

    await vi.waitFor(() => { expect(getStatus).toHaveBeenCalledTimes(2) });
    await openIncidentSession("incident-1");
    await openIncidentSession("incident-1");

    expect(getStatus).toHaveBeenCalledTimes(2);
  });

  it("reconciles every persisted session after the list loads", async () => {
    localStorage.setItem("bitsentry_incidents", JSON.stringify([
      { id: "incident-1", title: "First", createdAt: "2026-10-01T00:00:00.000Z", prompt: "Check", state: "RUNNING", sessionId: "session-all-1" },
      { id: "incident-2", title: "Second", createdAt: "2026-10-01T00:00:00.000Z", prompt: "Check", state: "RUNNING", sessionId: "session-all-2" },
    ]));
    const getStatus = vi.fn(async () => null);
    const agent = createAgentServicePort({ getStatus });
    stop = installIncidentSessions(agent, new QueryClient());

    await openIncidentSession("incident-1");

    expect(getStatus).toHaveBeenCalledWith("session-all-2");
  });
});
