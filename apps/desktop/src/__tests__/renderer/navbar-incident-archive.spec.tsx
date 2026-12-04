// @vitest-environment jsdom

import React from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import Navbar, { installNavbar } from "@bitsentry-ce/components/layout/Navbar";
import { BitsentryServicesProvider } from "@bitsentry-ce/components/services/context";
import { useIncidentListStore } from "@bitsentry-ce/components/investigation/incidents/incidentListStore";
import { spyOnTranslation } from "../helpers/spyOnTranslation";
import { spyOnRelativeTime } from "../helpers/spyOnRelativeTime";

spyOnRelativeTime();
spyOnTranslation((key) =>
  ({
    "common.navbar.archiveIncident": "Archive incident",
    "navigation.navbar.bitsentry": "BitSentry",
    "navigation.navbar.diagnosis": "Diagnosis",
    "navigation.navbar.incidents": "Incidents",
    "navigation.navbar.more": "More",
    "navigation.navbar.noIncidentsYet": "No incidents yet",
    "navigation.navbar.runbooks": "Runbooks",
    "navigation.navbar.results": "Results",
    "navigation.navbar.logOut": "Log out",
    "navigation.navbar.profile": "Profile",
    "navigation.navbar.settings": "Settings",
  })[key] ?? key,
);

const incident = {
  id: "incident-1",
  title: "Archived after click",
  createdAt: "2026-09-03T00:00:00.000Z",
  archived: false,
  lastMessagePreview: null,
};

function createServices() {
  return {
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
    incidents: {
      listThreads: vi.fn(async () => ({ threads: [incident], total: 1 })),
      archiveThread: vi.fn(async () => ({ archived: true })),
      unarchiveThread: vi.fn(async () => ({ archived: false })),
    },
  } as never;
}

beforeEach(() => {
  useIncidentListStore.setState({ incidents: [], loaded: false, loadedFrom: null });
  localStorage.clear();
  localStorage.setItem("bitsentry_incidents", JSON.stringify([incident]));
});

let stopNavbar: (() => void) | undefined;

afterEach(() => {
  cleanup();
  stopNavbar?.();
  stopNavbar = undefined;
  localStorage.clear();
  vi.clearAllMocks();
});

function renderNavbar(path: string) {
  const services = createServices();
  const queryClient = new QueryClient();
  const navbar = installNavbar(queryClient, services);
  const router = createMemoryRouter([{ path: "*", element: <Navbar /> }], { initialEntries: ["/"] });
  const updateRoute = () => { navbar.navigate(router.state.location.pathname, router.state.location.search); };
  const unsubscribe = router.subscribe(updateRoute);
  void router.navigate(path);
  stopNavbar = () => { unsubscribe(); router.dispose(); navbar.dispose(); };
  return render(
    <QueryClientProvider client={queryClient}>
      <BitsentryServicesProvider services={services}>
        <RouterProvider router={router} />
      </BitsentryServicesProvider>
    </QueryClientProvider>,
  );
}

describe("Navbar incident archive synchronization", () => {
  it("persists the web archive and hides the incident", async () => {
    // On its own route the incidents page owns the list.
    useIncidentListStore.getState().setAll([{ ...incident, prompt: "", state: "IDLE" }]);
    renderNavbar("/incidents");

    fireEvent.click(await screen.findByTitle("Archive incident"));

    await waitFor(() => {
      expect(JSON.parse(localStorage.getItem("bitsentry_incidents") ?? "[]"))
        .toMatchObject([{ id: "incident-1", archived: true }]);
      expect(screen.queryByText("Archived after click")).toBeNull();
    });
  });

  it("removes the archived incident from the navbar on another page", async () => {
    renderNavbar("/runbooks");

    fireEvent.click(screen.getByRole("link", { name: "Incidents" }));
    fireEvent.click(await screen.findByTitle("Archive incident"));

    await waitFor(() => {
      expect(screen.queryByText("Archived after click")).toBeNull();
      expect(JSON.parse(localStorage.getItem("bitsentry_incidents") ?? "[]"))
        .toMatchObject([{ id: "incident-1", archived: true }]);
    });
  });
});
