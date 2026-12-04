import "@bitsentry-ce/components/desktop/desktop-index.css";
import { useState } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { userEvent } from "vitest/browser";
import IncidentIntegrationsRail, { IntegrationsRailTriggers } from "@bitsentry-ce/components/investigation/IncidentIntegrationsRail";
import { initI18nForTests } from "../helpers/initI18nForTests";

initI18nForTests();

function Harness() {
  const [open, setOpen] = useState(false);
  const state: Parameters<typeof IntegrationsRailTriggers>[0]["state"] = {
    open,
    view: "sources",
    summary: { resourceCount: 1, selectedCount: 0, operationCount: 0, pendingCount: 0, deliveryCount: 0, attentionCount: 0, pendingIds: [] },
    toggle: () => { setOpen((current) => !current); },
  };
  return <QueryClientProvider client={new QueryClient()}>
    <IntegrationsRailTriggers state={state} />
    <IncidentIntegrationsRail isOpen={open} view="sources" onViewChange={() => undefined} onClose={() => { setOpen(false); }} threadId="incident-1" disabled={false} />
  </QueryClientProvider>;
}

afterEach(cleanup);

describe("incident rail focus in Chromium", () => {
  it("focuses the opened rail and returns focus to its trigger", async () => {
    render(<Harness />);
    const trigger = screen.getByRole("button", { name: /Sources/ });
    await userEvent.click(trigger);
    const rail = document.querySelector("aside");
    expect(rail?.getAttribute("aria-hidden")).toBe("false");
    expect(document.activeElement).toBe(rail);

    const close = rail?.querySelector("button[aria-label]");
    if (!(close instanceof HTMLButtonElement)) throw new Error("Rail close button is missing");
    await userEvent.click(close);
    expect(document.activeElement).toBe(trigger);
  });
});
