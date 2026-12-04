// @vitest-environment jsdom

import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMemoryRouter, MemoryRouter, RouterProvider } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import Navbar, { installNavbar } from "@bitsentry-ce/components/layout/Navbar";
import { notifyIncidentAttentionChanged, readUnseenIncidentOutcomes } from "@bitsentry-ce/components/layout/incident-nav-status";
import { BitsentryServicesProvider } from "@bitsentry-ce/components/services/context";
import { useIncidentListStore } from "@bitsentry-ce/components/investigation/incidents/incidentListStore";
import type { IncidentThread } from "@bitsentry-ce/components/investigation/incidents/types";
import { spyOnTranslation } from "../helpers/spyOnTranslation";
import { spyOnRelativeTime } from "../helpers/spyOnRelativeTime";

spyOnRelativeTime();
spyOnTranslation((key) =>
  ({
    "navigation.navbar.incidents": "Incidents",
    "navigation.navbar.incidentStatus.completed": "Completed",
    "navigation.navbar.incidentStatus.failed": "Failed",
    "navigation.navbar.incidentStatus.needsInput": "Needs your input",
    "navigation.navbar.incidentStatus.working": "Working",
  })[key] ?? key,
);

type AgentEventHandler = (data: { sessionId: string; kind: "snapshot"; sequence: number; event: unknown; snapshot?: { threadState: string } }) => void;

function createServices(listProposals: () => Promise<unknown[]>, listThreads?: () => Promise<{ threads: never[] }>) {
  const handlers: AgentEventHandler[] = [];
  const services = {
    runtime: {
      getAuthSession: () => ({
        user: { id: 1, email: "qa@example.com" },
        isAuthenticated: true,
        isLoading: false,
      }),
      logout: vi.fn(),
      navigate: vi.fn(),
      getConnectionStatus: () => true,
    },
    runbooks: {} as never,
    incidents: listThreads === undefined ? undefined : { listThreads },
    agent: {
      listRunbookAuthoringProposals: vi.fn(listProposals),
      onEvent: (handler: AgentEventHandler) => {
        handlers.push(handler);
        return () => {};
      },
    },
  } as never;
  const emit = (sessionId: string, threadState: string) => {
    act(() => handlers.forEach((handler) => handler({ sessionId, kind: "snapshot", sequence: 1, event: {}, snapshot: { threadState } })));
  };
  return { services, emit };
}

let stopNavbar: (() => void) | undefined;

function renderNavbar(path: string, services: never) {
  const client = new QueryClient();
  const navbar = installNavbar(client, services);
  const router = createMemoryRouter([{ path: "*", element: <Navbar /> }], { initialEntries: [path] });
  const updateRoute = () => { navbar.navigate(router.state.location.pathname, router.state.location.search); };
  updateRoute();
  const unsubscribe = router.subscribe(updateRoute);
  stopNavbar = () => { unsubscribe(); router.dispose(); navbar.dispose(); };
  return render(
    <QueryClientProvider client={client}>
      <BitsentryServicesProvider services={services}><RouterProvider router={router} /></BitsentryServicesProvider>
    </QueryClientProvider>,
  );
}

function storeIncidents(incidents: Array<Pick<IncidentThread, "id" | "title" | "state"> & Partial<IncidentThread>>) {
  useIncidentListStore.getState().setAll(
    incidents.map((incident) => ({ createdAt: "2026-10-01T00:00:00.000Z", prompt: "", ...incident })),
  );
}

afterEach(() => {
  cleanup();
  stopNavbar?.();
  localStorage.clear();
  useIncidentListStore.setState({ incidents: [], loaded: false, loadedFrom: null });
});

describe("Navbar incident status", () => {
  it("requires navbar installation at startup", () => {
    expect(() => render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <Navbar />
        </MemoryRouter>
      </QueryClientProvider>,
    )).toThrow("installNavbar(queryClient, services) must run at app startup before Navbar renders");
  });

  it("starts the incidents tour with a signal that disposal aborts", () => {
    const client = new QueryClient();
    const { services } = createServices(async () => []);
    let tourSignal: AbortSignal | undefined;
    const onReady = vi.fn((signal: AbortSignal) => { tourSignal = signal; });
    const navbar = installNavbar(client, services, onReady);

    expect(onReady).toHaveBeenCalledTimes(1);
    expect(tourSignal?.aborted).toBe(false);

    navbar.dispose();

    expect(tourSignal?.aborted).toBe(true);
  });

  it("shows a finished run until the engineer opens the incident", async () => {
    storeIncidents([
      { id: "disk", title: "Disk full", state: "RUNNING", sessionId: "session-disk" },
      { id: "other", title: "Other incident", state: "IDLE" },
    ]);
    const { services, emit } = createServices(async () => []);
    renderNavbar("/incidents?id=other", services);

    expect(await screen.findByRole("img", { name: "Working" })).toBeTruthy();

    emit("session-disk", "COMPLETED");
    expect(await screen.findByRole("img", { name: "Completed" })).toBeTruthy();

    expect(readUnseenIncidentOutcomes().disk).toBe("completed");
    fireEvent.click(screen.getByText("Disk full"));
    await waitFor(() => expect(screen.queryByRole("img", { name: "Completed" })).toBeNull());
    expect(readUnseenIncidentOutcomes().disk).toBeUndefined();
  });

  it("asks for input while a runbook draft waits for approval", async () => {
    storeIncidents([{ id: "disk", title: "Disk full", state: "COMPLETED" }]);
    let proposals = [{ isLatest: true, status: "pending_approval" }];
    const { services } = createServices(async () => proposals);
    renderNavbar("/incidents", services);

    expect(await screen.findByText("Needs your input")).toBeTruthy();

    proposals = [{ isLatest: true, status: "approved" }];
    act(() => notifyIncidentAttentionChanged());
    await waitFor(() => expect(screen.queryByText("Needs your input")).toBeNull());
  });

  it("loads incidents when the accordion opens on the runbooks route", async () => {
    const listThreads = vi.fn(async () => ({ threads: [] }));
    const { services } = createServices(async () => [], listThreads);
    renderNavbar("/runbooks", services);

    fireEvent.click(screen.getByText("Incidents"));

    await waitFor(() => { expect(listThreads).toHaveBeenCalledWith({ limit: 100, includeArchived: true }); });
  });
});
