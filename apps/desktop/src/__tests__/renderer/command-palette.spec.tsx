// @vitest-environment jsdom

import React from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DesktopCommandPalette } from "@bitsentry-ce/components/desktop/DesktopCommandPalette";
import { BitsentryServicesProvider } from "@bitsentry-ce/components/services/context";
import { createRunbookServices } from "../helpers/createRunbookServices";
import {
  createCommandPalette,
  installGlobalShortcuts,
  CommandPaletteHost,
  CommandPaletteProvider,
  useCommandPalette,
  defaultNavigationCommands,
  type ShortcutCommand,
  type CommandPaletteGroup,
} from "@bitsentry-ce/components/shortcuts";
import { spyOnTranslation } from "../helpers/spyOnTranslation";

spyOnTranslation((key) =>
  ({
    "common.shortcuts.commands.goToIncidents": "Go to Incidents",
    "common.shortcuts.commands.goToRunbooks": "Go to Runbooks",
    "common.shortcuts.commands.newIncident": "New incident",
    "common.shortcuts.commands.showShortcuts": "Show keyboard shortcuts",
    "common.shortcuts.paletteTitle": "Command palette",
    "common.shortcuts.title": "Keyboard shortcuts",
  })[key] ?? key,
);

let stopShortcuts: (() => void) | undefined;

function renderPalette(groups?: CommandPaletteGroup[]) {
  const navigate = vi.fn();
  const palette = createCommandPalette();
  const commands: ShortcutCommand[] = defaultNavigationCommands(navigate, {
    togglePalette: palette.getSnapshot().togglePalette,
    showShortcuts: palette.getSnapshot().openShortcuts,
    newIncident: () => navigate("new"),
  });
  stopShortcuts = installGlobalShortcuts(() => commands);
  render(
    <CommandPaletteProvider palette={palette}>
      <CommandPaletteHost commands={commands} groups={groups} />
    </CommandPaletteProvider>,
  );
  return navigate;
}

function press(key: string, init: KeyboardEventInit = {}) {
  act(() => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }));
  });
}

afterEach(() => {
  cleanup();
  stopShortcuts?.();
});

describe("CommandPalette", () => {
  it("provides a default palette and renders without installed shortcuts", () => {
    function DefaultPalette() {
      const { openPalette } = useCommandPalette();
      return <><button type="button" onClick={openPalette}>Open default palette</button><CommandPaletteHost commands={[]} /></>;
    }
    render(<CommandPaletteProvider><DefaultPalette /></CommandPaletteProvider>);
    fireEvent.click(screen.getByRole("button", { name: "Open default palette" }));
    expect(screen.getByRole("combobox")).toBeTruthy();
  });

  it("renders the desktop palette without desktop shortcut installation", () => {
    expect(() => render(
      <QueryClientProvider client={new QueryClient()}>
        <BitsentryServicesProvider services={{ runbooks: createRunbookServices() }}><MemoryRouter>
          <DesktopCommandPalette />
        </MemoryRouter></BitsentryServicesProvider>
      </QueryClientProvider>,
    )).not.toThrow();
  });

  it("opens with mod+k, filters, moves with arrows and runs with Enter", () => {
    const navigate = renderPalette();
    // jsdom is not macOS, so mod is Control.
    press("k", { ctrlKey: true });
    const input = screen.getByRole("combobox");

    fireEvent.change(input, { target: { value: "go to" } });
    const options = screen.getAllByRole("option");
    expect(options.map((option) => option.textContent)).toEqual(
      expect.arrayContaining([expect.stringContaining("Go to Incidents"), expect.stringContaining("Go to Runbooks")]),
    );
    expect(options[0].getAttribute("aria-selected")).toBe("true");

    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(screen.getAllByRole("option")[1].getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(input, { key: "Enter" });

    expect(navigate).toHaveBeenCalledWith("/runbooks");
    expect(screen.queryByRole("combobox")).toBeNull();
  });

  it("does not fire letter shortcuts while typing in the palette", () => {
    const navigate = renderPalette();
    press("k", { ctrlKey: true });
    const input = screen.getByRole("combobox");
    act(() => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "c", bubbles: true, cancelable: true }));
    });
    expect(navigate).not.toHaveBeenCalled();
  });

  it("runs g sequences and c outside inputs, and shows dynamic groups", () => {
    const run = vi.fn();
    const navigate = renderPalette([
      { id: "recent", heading: "Recent incidents", items: [{ id: "a", label: "Disk full on db-1", run }] },
    ]);
    press("g");
    press("i");
    expect(navigate).toHaveBeenCalledWith("/incidents");
    press("c");
    expect(navigate).toHaveBeenCalledWith("new");

    press("k", { ctrlKey: true });
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "disk" } });
    fireEvent.click(screen.getByRole("option", { name: /Disk full/ }));
    expect(run).toHaveBeenCalled();
  });

  it("opens the shortcuts dialog with ?", () => {
    renderPalette();
    press("?", { shiftKey: true });
    expect(screen.getByRole("dialog", { name: "Keyboard shortcuts" })).toBeTruthy();
  });
});
