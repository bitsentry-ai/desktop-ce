// @vitest-environment jsdom

import { render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { expect, it, vi } from "vitest";
import { getSharedI18nInstance } from "@bitsentry-ce/i18n";
import { DesktopAppShell } from "@bitsentry-ce/components/desktop/DesktopAppShell";
import { installNavbar } from "@bitsentry-ce/components/layout/Navbar";
import { BitsentryServicesProvider } from "@bitsentry-ce/components/services/context";
import { createRunbookServices } from "../helpers/createRunbookServices";

function Empty() {
  return null;
}

it("loads the texts of the Results tour, and those of its errors for the Results page, before it shows them", async () => {
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  const client = new QueryClient();
  const services = { runbooks: createRunbookServices() };
  const navbar = installNavbar(client, services);
  const open = (path: string) => render(
    <QueryClientProvider client={client}>
      <BitsentryServicesProvider services={services}>
        <MemoryRouter initialEntries={[path]}>
          <DesktopAppShell AppSettingsPage={Empty} RunbookPage={Empty} />
        </MemoryRouter>
      </BitsentryServicesProvider>
    </QueryClientProvider>,
  );

  open("/tour/results");
  expect(await screen.findByText(/Started /, undefined, { timeout: 4000 })).toBeTruthy();
  open("/results");
  await vi.waitFor(() => { expect(getSharedI18nInstance().exists("errors.retry.tryAgain")).toBe(true); });
  navbar.dispose();
});
