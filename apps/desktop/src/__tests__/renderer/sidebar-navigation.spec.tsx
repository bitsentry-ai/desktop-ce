// @vitest-environment jsdom

import React from "react";
import { fireEvent, render, screen, cleanup } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SidebarMoreLink, SidebarRow } from "@bitsentry-ce/components/layout/SidebarRows";

function Location() {
  const location = useLocation();
  return <output aria-label="Current path">{location.pathname}</output>;
}

function renderLinks(onRow: () => void, onMore: () => void) {
  return render(<MemoryRouter>
    <SidebarRow to="/incidents" title="Incidents" active={false} onNavigate={onRow} />
    <SidebarMoreLink to="/results" label="View all results" onNavigate={onMore} />
    <Location />
  </MemoryRouter>);
}

describe("sidebar navigation callbacks", () => {
  afterEach(cleanup);
  it("notifies once when a row navigates", () => {
    const onNavigate = vi.fn();
    renderLinks(onNavigate, vi.fn());

    const row = screen.getByRole<HTMLAnchorElement>("link", { name: "Incidents" });
    row.target = "_self";
    fireEvent.click(row);

    expect(onNavigate).toHaveBeenCalledTimes(1);
    expect(screen.getByLabelText("Current path").textContent).toBe("/incidents");
  });

  it("notifies once when a more link navigates", () => {
    const onNavigate = vi.fn();
    renderLinks(vi.fn(), onNavigate);

    fireEvent.click(screen.getByRole("link", { name: "View all results" }));

    expect(onNavigate).toHaveBeenCalledTimes(1);
    expect(screen.getByLabelText("Current path").textContent).toBe("/results");
  });

  it("ignores modified clicks the router does not handle", () => {
    const onNavigate = vi.fn();
    renderLinks(onNavigate, vi.fn());
    const row = screen.getByRole<HTMLAnchorElement>("link", { name: "Incidents" });

    const preventNativeNavigation = (event: MouseEvent) => { event.preventDefault(); };
    document.addEventListener("click", preventNativeNavigation);
    try {
      fireEvent.click(row, { ctrlKey: true });
      fireEvent.click(row, { button: 1 });
      expect(screen.getByLabelText("Current path").textContent).toBe("/");
      row.target = "_blank";
      fireEvent.click(row);
    } finally {
      document.removeEventListener("click", preventNativeNavigation);
    }

    expect(onNavigate).not.toHaveBeenCalled();
  });
});
