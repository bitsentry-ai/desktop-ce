// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GlobalVariablesSettingsSection } from "@bitsentry-ce/components/settings/GlobalVariablesSettingsSection";
import { createRunbookServices } from "../helpers/createRunbookServices";
import { BitsentryServicesProvider } from "@bitsentry-ce/components/services/context";
import type { GlobalVariable } from "@bitsentry-ce/components/services";
import { spyOnTranslation } from "../helpers/spyOnTranslation";

spyOnTranslation((key, options) => typeof options?.key === "string" ? `${key}:${options.key}` : key);

function variable(id: string, key: string): GlobalVariable {
  return { id, key, value: "value", description: "", secure: false, scope: { product: "bitsentry-desktop", owner: "local_app" }, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" };
}

function renderSettings(initial: GlobalVariable[], deleteFailure = false, loadFailure = false) {
  const globals = [...initial];
  const update = vi.fn(async (id: string, patch: Partial<GlobalVariable>) => {
    const index = globals.findIndex((row) => row.id === id);
    if (index >= 0) globals[index] = { ...globals[index], ...patch };
    return globals[index];
  });
  const remove = vi.fn(async (id: string) => {
    if (deleteFailure) throw new Error("delete refused");
    const index = globals.findIndex((row) => row.id === id);
    if (index >= 0) globals.splice(index, 1);
    return { deleted: true };
  });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const create = vi.fn(async (input: { key: string; value?: string; description?: string; secure: boolean }) => {
    const row = { ...variable("c", input.key), value: input.value ?? "value", description: input.description ?? "", secure: input.secure };
    globals.push(row);
    return row;
  });
  const services = {
    runbooks: createRunbookServices(),
    globalVariables: {
      list: vi.fn(async () => {
        if (loadFailure) throw new Error("database is locked");
        return [...globals];
      }),
      create,
      update,
      delete: remove,
    },
  };
  const view = render(
    <QueryClientProvider client={queryClient}>
      <BitsentryServicesProvider services={services}>
        <GlobalVariablesSettingsSection />
      </BitsentryServicesProvider>
    </QueryClientProvider>,
  );
  return { update, remove, view };
}

async function advance(milliseconds: number) {
  await act(async () => { await vi.advanceTimersByTimeAsync(milliseconds); });
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("GlobalVariablesSettingsSection", () => {
  it("revalidates a blocked draft after another variable frees its key", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { update } = renderSettings([variable("a", "alpha"), variable("b", "beta")]);
    fireEvent.click(await screen.findByRole("button", { name: "alpha" }));
    fireEvent.change(screen.getByDisplayValue("alpha"), { target: { value: "beta" } });
    await advance(600);
    expect(update).not.toHaveBeenCalled();
    expect(screen.getByText("common.globalVariablesSettingsSection.variableAlreadyExists:beta")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "beta" }));
    fireEvent.change(screen.getAllByDisplayValue("beta")[1], { target: { value: "renamed" } });
    await advance(600);

    expect(update).toHaveBeenCalledWith("b", expect.objectContaining({ key: "renamed" }));
    await advance(600);
    expect(update).toHaveBeenCalledWith("a", expect.objectContaining({ key: "beta" }));
    expect(screen.queryByText("common.globalVariablesSettingsSection.variableAlreadyExists:beta")).toBeNull();
  });

  it("validates drafts against variables created after the last edit", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { update } = renderSettings([variable("a", "alpha"), variable("b", "beta")]);
    fireEvent.click(await screen.findByRole("button", { name: "alpha" }));
    fireEvent.change(screen.getByDisplayValue("alpha"), { target: { value: "renamed" } });
    await advance(600);

    fireEvent.click(screen.getByRole("button", { name: "common.globalVariablesSettingsSection.addVariable" }));
    fireEvent.change(screen.getByPlaceholderText("environment"), { target: { value: "C" } });
    fireEvent.click(screen.getByRole("button", { name: "common.globalVariablesSettingsSection.create" }));
    await act(async () => { await Promise.resolve(); });
    fireEvent.click(screen.getByRole("button", { name: "beta" }));
    fireEvent.change(screen.getByDisplayValue("beta"), { target: { value: "C" } });
    await advance(600);

    expect(update).not.toHaveBeenCalledWith("b", expect.objectContaining({ key: "C" }));
  });

  it("keeps a pending edit when deletion fails", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { update, remove } = renderSettings([variable("a", "alpha")], true);
    fireEvent.click(await screen.findByRole("button", { name: "alpha" }));
    fireEvent.change(screen.getByDisplayValue("alpha"), { target: { value: "edited" } });
    fireEvent.click(screen.getByRole("button", { name: "common.actions.delete" }));
    expect(remove).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "common.actions.delete" }));
    await act(async () => { await Promise.resolve(); });
    expect(remove).toHaveBeenCalledWith("a");
    await advance(600);
    expect(update).toHaveBeenCalledWith("a", expect.objectContaining({ key: "edited" }));
  });

  it("does not crash when the variables cannot be loaded", async () => {
    renderSettings([], false, true);
    expect((await screen.findByRole("alert")).textContent).toContain("database is locked");
  });
});
