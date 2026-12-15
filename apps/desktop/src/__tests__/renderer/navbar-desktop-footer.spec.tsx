// @vitest-environment jsdom

import React from "react";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BitsentryServicesProvider } from "@bitsentry-ce/components/services/context";
import { spyOnUsageTranslation } from "../helpers/agentUsageFixtures";

vi.hoisted(() => {
  const access = { claude_code: false, codex: false, opencode: false, antigravity: false };
  const usage = {
    getAccess: () => Promise.resolve(access),
    setAccess: () => Promise.resolve(access),
    getSummary: () => Promise.reject(new Error("not used")),
    getLimits: () => Promise.reject(new Error("not used")),
  };
  Object.assign(window, { bitsentry: { agentUsage: usage } });
});

spyOnUsageTranslation();

import Navbar, { installNavbar } from "@bitsentry-ce/components/layout/Navbar";

function createServices() {
  return {
    runtime: {
      getAuthSession: () => ({ user: { id: 1, email: "qa@example.com" }, isAuthenticated: true, isLoading: false }),
      logout: vi.fn(),
      navigate: vi.fn(),
      getConnectionStatus: () => true,
    },
    runbooks: {} as never,
    incidents: undefined,
    agent: {
      listRunbookAuthoringProposals: vi.fn(async () => []),
      onEvent: () => () => {},
    },
  } as never;
}

let stopNavbar: (() => void) | undefined;

function renderNavbar(path: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const services = createServices();
  const navbar = installNavbar(client, services);
  const router = createMemoryRouter([{ path: "*", element: <Navbar /> }], { initialEntries: [path] });
  navbar.navigate(router.state.location.pathname, router.state.location.search);
  stopNavbar = () => { router.dispose(); navbar.dispose(); };
  return render(
    <QueryClientProvider client={client}>
      <BitsentryServicesProvider services={services}><RouterProvider router={router} /></BitsentryServicesProvider>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  stopNavbar?.();
  localStorage.clear();
});

describe("Desktop sidebar footer", () => {
  it("keeps Usage out of the main navigation and links to it from the bottom row", async () => {
    const { container } = renderNavbar("/runbooks");
    const usageLinks = await screen.findAllByRole("link", { name: "Usage" });
    expect(usageLinks).toHaveLength(1);
    const footer = container.querySelector(".bs-sidebar-footer");
    expect(footer).not.toBeNull();
    expect(usageLinks[0]?.closest(".bs-sidebar-footer")).toBe(footer);
    expect(usageLinks[0]?.getAttribute("data-tour")).toBe("nav-usage");
    expect(container.querySelector('[data-tour="nav-runbooks"]')).not.toBeNull();
  });

  it("shows Settings as an icon with an accessible name and no visible text", () => {
    const { container } = renderNavbar("/app-settings");
    const footer = container.querySelector<HTMLElement>(".bs-sidebar-footer");
    if (footer === null) throw new Error("the sidebar footer row did not render");
    const settings = within(footer).getByRole("link", { name: "Settings" });
    expect(settings.getAttribute("data-tour")).toBe("nav-app-settings");
    expect(settings.getAttribute("title")).toBe("Settings");
    expect(settings.textContent).toBe("");
    expect(settings.className).toContain("active");
    expect(container.querySelectorAll('[data-tour="nav-app-settings"]')).toHaveLength(1);
  });
});
