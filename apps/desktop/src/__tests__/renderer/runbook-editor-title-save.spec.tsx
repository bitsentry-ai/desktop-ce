// @vitest-environment jsdom
import React, { type ComponentProps } from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { DragDropProvider } from "@dnd-kit/react";
import { isSortable, useSortable } from "@dnd-kit/react/sortable";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { installI18n, I18nProvider, loadNamespaces } from "@bitsentry-ce/i18n";
import DesktopRunbookPage from "@bitsentry-ce/components/desktop/DesktopRunbookPage";
import { installRunbookCatalogUpdates } from "@bitsentry-ce/components/desktop/runbook/useRunbookCatalogFlow";
import { installNavbar } from "@bitsentry-ce/components/layout/Navbar";
import type { SortableItemProps } from "@bitsentry-ce/components/desktop/runbook/RunbookActionList";
import { BitsentryServicesProvider } from "@bitsentry-ce/components/services/context";
import { createDesktopLocalBitsentryServices } from "@bitsentry-ce/components/services/desktop-local-services";
import { TooltipProvider } from "@bitsentry-ce/components/ui/tooltip";
import type { RunbookRecord } from "@bitsentry-ce/components/services";

// jsdom has no layout APIs; drag and drop (on import) and the editor's scrolling use them.
vi.hoisted(() => {
  if (globalThis.ResizeObserver === undefined) {
    Object.defineProperty(globalThis, "ResizeObserver", { configurable: true, writable: true, value: class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } });
  }
  if (globalThis.PointerEvent === undefined) {
    Object.defineProperty(globalThis, "PointerEvent", { configurable: true, writable: true, value: MouseEvent });
  }
  Element.prototype.scrollIntoView ??= () => {};
  // The preload bridge: nothing pushes events, and other calls have no data.
  const unsubscribe = () => {};
  const subscribe = () => unsubscribe;
  const noData = async () => undefined;
  const quietNamespace = new Proxy(
    {},
    { get: (_target, name) => (String(name).startsWith("on") ? subscribe : noData) },
  );
  const namespaces = new Map<string, unknown>([
    ["updater", { getState: async () => ({ status: "idle" }), onState: subscribe }],
  ]);
  (window as { bitsentry?: unknown }).bitsentry = new Proxy(
    {},
    { get: (_target, name) => namespaces.get(String(name)) ?? quietNamespace },
  );
});

type PageProps = ComponentProps<typeof DesktopRunbookPage>;

function SortableItem({ children, ...options }: SortableItemProps) {
  const { ref, isDragging, isDragSource, isDropTarget } = useSortable(options);
  return children({ ref, isDragging, isDragSource, isDropTarget });
}

const dragDropRuntime = {
  DragDropProvider,
  isSortable: isSortable as PageProps["dragDropRuntime"]["isSortable"],
  SortableItem,
} satisfies PageProps["dragDropRuntime"];


// The app loads the runbooks texts before it opens the screen; so does this test.
beforeAll(() => loadNamespaces(["runbooks"]));

let stopUpdates: Array<() => void> = [];
let failMeta = false;
let failDelete = false;

afterEach(() => {
  cleanup();
  for (const stop of stopUpdates) stop();
  stopUpdates = [];
  failMeta = false;
  failDelete = false;
  localStorage.clear();
  sessionStorage.clear();
  vi.restoreAllMocks();
});

/**
 * Stands in for the desktop main process: it holds one runbook, and keeps each
 * metadata save and delete waiting until the test lets it finish.
 */
function createMainProcess(initial: RunbookRecord, others: RunbookRecord[]) {
  let stored = structuredClone(initial);
  const pending: Array<() => void> = [];
  const deleted: unknown[] = [];
  const ipcInvoke = async <T,>(channel: string, payload?: unknown): Promise<T> => {
    switch (channel) {
      case "runbooks:list":
        return structuredClone([stored, ...others]) as T;
      case "runbooks:get":
        return structuredClone(stored) as T;
      case "runbooks:updateMeta":
        if (failMeta) throw new Error("disk full");
        return new Promise<T>((resolve) => {
          pending.push(() => {
            // Like the real store: the details change, the revision does not.
            const { title } = payload as { title?: string };
            stored = {
              ...stored,
              title: title ?? stored.title,
              updatedAt: new Date(Date.parse(stored.updatedAt) + 5000).toISOString(),
            };
            resolve(structuredClone(stored) as T);
          });
        });
      case "runbooks:deleteAction": {
        if (failDelete) throw new Error("disk full");
        const { actionId } = payload as { actionId: string };
        const actions = stored.actions.filter((action) => action.id !== actionId);
        return new Promise<T>((resolve) => {
          pending.push(() => {
            stored = { ...stored, actions };
            resolve(structuredClone(stored) as T);
          });
        });
      }
      case "runbooks:delete":
        deleted.push(payload);
        return { ok: true } as T;
      case "globals:list":
        return [] as T;
      case "settings:getGeneral":
        return {} as T;
      default:
        // Connectors, error sources and the rest: nothing installed.
        return { data: [] } as T;
    }
  };
  return {
    ipcInvoke,
    deleted,
    /** Lets every waiting save finish, then lets the page handle the replies. */
    async finishSaves() {
      await act(async () => {
        for (const finish of pending.splice(0)) finish();
        // Every follow-up is a promise; one macrotask runs after all of them.
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    },
    pendingSaves: () => pending.length,
  };
}

function renderEditor(runbook: RunbookRecord, others: RunbookRecord[] = []) {
  const main = createMainProcess(runbook, others);
  const localeState = installI18n({ locale: "en-US", detectLocale: false });
  const queryClient = new QueryClient();
  const services = createDesktopLocalBitsentryServices({ ipcInvoke: main.ipcInvoke });
  const navbar = installNavbar(queryClient, services);
  const router = createMemoryRouter([{
    path: "*",
    element: <DesktopRunbookPage ipcInvoke={main.ipcInvoke} captureDesktopAnalyticsEvent={() => {}} dragDropRuntime={dragDropRuntime} />,
  }], { initialEntries: ["/"] });
  router.subscribe(() => { navbar.navigate(router.state.location.pathname, router.state.location.search); });
  void router.navigate(`/runbooks?id=${runbook.id}`);
  stopUpdates = [
    installRunbookCatalogUpdates(queryClient, () => undefined),
    navbar.dispose,
    () => { router.dispose(); },
  ];
  render(
    <QueryClientProvider client={queryClient}>
      <BitsentryServicesProvider
        services={services}
      >
        <I18nProvider localeState={localeState}>
          <TooltipProvider>
            <RouterProvider router={router} />
          </TooltipProvider>
        </I18nProvider>
      </BitsentryServicesProvider>
    </QueryClientProvider>,
  );
  return { ...main, open: (path: string) => act(async () => { await router.navigate(path); }) };
}

describe("runbook editor", () => {
  it("keeps a step added right after renaming the runbook", async () => {
    const user = userEvent.setup();
    const main = renderEditor({
      id: "rb-1",
      title: "New Runbook",
      description: "",
      revisionNumber: 1,
      createdAt: "2026-11-17T00:00:00.000Z",
      updatedAt: "2026-11-17T00:00:00.000Z",
      actions: [],
    });

    const title = await screen.findByPlaceholderText("Runbook title");
    // Select the old title and type over it.
    await user.tripleClick(title);
    await user.keyboard("Renamed");
    // The click moves focus off the title, which starts saving it.
    await user.click(screen.getByRole("button", { name: "Add first action" }));
    await user.click(screen.getByRole("button", { name: /Run a command/ }));
    expect(main.pendingSaves()).toBe(1);
    expect(screen.getByPlaceholderText("./scripts/fetch-logs.sh --since 1h")).toBeTruthy();

    await main.finishSaves();

    expect(screen.getByPlaceholderText("./scripts/fetch-logs.sh --since 1h")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Add first action" })).toBeNull();
    expect(screen.getByPlaceholderText<HTMLInputElement>("Runbook title").value).toBe("Renamed");
  });

  it.each([false, true])("reverts the title when the metadata save fails (step opened first: %s)", async (openStep) => {
    failMeta = true;
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const user = userEvent.setup();
    renderEditor({
      id: "rb-1", title: "Original", description: "", revisionNumber: 1,
      createdAt: "2026-11-17T00:00:00.000Z", updatedAt: "2026-11-17T00:00:00.000Z",
      actions: [{ id: "a", type: "shell", title: "Check disk", command: "df -h" }],
    });
    const title = await screen.findByPlaceholderText("Runbook title");
    if (openStep) {
      await user.click(screen.getByText("Check disk"));
      await screen.findByDisplayValue("df -h");
    }
    await user.tripleClick(title);
    await user.keyboard("Renamed");
    await user.click(document.body);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(screen.getByPlaceholderText<HTMLInputElement>("Runbook title").value).toBe("Original");
  });

  const diskCheck: RunbookRecord = {
    id: "rb-1", title: "Disk check", description: "", revisionNumber: 1,
    createdAt: "2026-11-17T00:00:00.000Z", updatedAt: "2026-11-17T00:00:00.000Z",
    actions: [{ id: "a", type: "shell", title: "Check disk", command: "df -h" }],
  };

  it("keeps a new step's title after a visit to another runbook, also when typing goes on", async () => {
    const user = userEvent.setup();
    const main = renderEditor(diskCheck, [{ ...diskCheck, id: "rb-2", title: "Other", actions: [] }]);
    await user.click(await screen.findByRole("button", { name: "Add step" }));
    await user.click(screen.getByRole("button", { name: /Run a command/ }));
    await user.keyboard("Restart");

    await main.open("/runbooks?id=rb-2");
    expect(screen.queryByDisplayValue("Restart")).toBeNull();
    await main.open("/runbooks?id=rb-1");
    fireEvent.change(screen.getByDisplayValue("Restart"), { target: { value: "Restart nginx" } });

    expect(screen.getByDisplayValue("Restart nginx")).toBeTruthy();
    expect(screen.getByText("Check disk")).toBeTruthy();
  });

  it("keeps a new step's text when another step is deleted", async () => {
    const user = userEvent.setup();
    const main = renderEditor({ ...diskCheck, actions: [...diskCheck.actions, { id: "b", type: "shell", title: "Uptime", command: "uptime" }] });
    await user.click((await screen.findAllByRole("button", { name: "Delete action" }))[0]);
    await user.click(screen.getByRole("button", { name: "Add step" }));
    await user.click(screen.getByRole("button", { name: /Run a command/ }));
    await user.keyboard("Restart");
    await main.finishSaves();
    expect(screen.getByDisplayValue("Restart")).toBeTruthy();
    expect(screen.queryByText("Check disk")).toBeNull();

    await user.click(screen.getAllByRole("button", { name: "Delete action" })[0]);
    await main.finishSaves();
    expect(screen.getByDisplayValue("Restart")).toBeTruthy();
    expect(screen.getByText("Uptime")).toBeTruthy();
  });

  it("keeps the open step's text when deleting it fails", async () => {
    failDelete = true;
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const user = userEvent.setup();
    renderEditor(diskCheck);
    await user.click(await screen.findByText("Check disk"));
    fireEvent.change(await screen.findByDisplayValue("df -h"), { target: { value: "df -i" } });
    await user.click(screen.getByRole("button", { name: "Delete action" }));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(screen.getByDisplayValue("df -i")).toBeTruthy();
  });

  it.each([
    ["the sidebar", "shown", "web\uFFFD01"],
    ["the sidebar", "without the hidden character", "web01"],
    ["the editor", "shown", "web\uFFFD01"],
    ["the editor", "without the hidden character", "web01"],
  ])("deletes a runbook from %s by its title %s", async (place, _name, typed) => {
    const user = userEvent.setup();
    const main = renderEditor({ ...diskCheck, title: "web\u202E01" });
    if (place === "the editor") await user.click(await screen.findByRole("button", { name: "More runbook actions" }));
    await user.click(await screen.findByRole(place === "the editor" ? "menuitem" : "button", { name: "Delete runbook" }));
    const dialog = within(await screen.findByRole(place === "the editor" ? "dialog" : "alertdialog"));
    const confirm = dialog.getByRole<HTMLButtonElement>("button", { name: "Delete runbook" });
    expect(dialog.getByText("web\uFFFD01")).toBeTruthy();

    const input = dialog.getByPlaceholderText("web\uFFFD01");
    fireEvent.change(input, { target: { value: "web1" } });
    expect(confirm.disabled).toBe(true);
    fireEvent.change(input, { target: { value: typed } });
    await user.click(confirm);

    expect(main.deleted).toEqual([{ id: "rb-1" }]);
  });

  it("does not delete a runbook with a title of hidden characters while nothing is typed", async () => {
    const user = userEvent.setup();
    renderEditor({ ...diskCheck, title: "\u200B" });
    await user.click(await screen.findByRole("button", { name: "Delete runbook" }));
    const dialog = within(await screen.findByRole("alertdialog"));
    expect(dialog.getByRole<HTMLButtonElement>("button", { name: "Delete runbook" }).disabled).toBe(true);
  });
});
