import type { JsonObject } from "@bitsentry-ce/core/shared/json";
import { describe, expect, it, vi } from "vitest";

import {
  createDesktopStateHandlers,
  type DesktopStateDatabase,
} from "@bitsentry-ce/core/features/desktop-state/desktop-state.handlers";

function createNoopTable() {
  return {
    count: vi.fn().mockResolvedValue(0),
    create: vi.fn().mockResolvedValue({}),
    deleteMany: vi.fn().mockResolvedValue({}),
    findMany: vi.fn().mockResolvedValue([]),
    findUnique: vi.fn().mockResolvedValue(null),
    upsert: vi.fn().mockResolvedValue({}),
  };
}

function createDesktopStateDatabase() {
  const runbookActionCreate = vi.fn().mockResolvedValue({});
  const investigationSessionCreate = vi.fn().mockResolvedValue({});
  const investigationSessionDeleteMany = vi.fn().mockResolvedValue({});
  const investigationSessionFindMany = vi.fn().mockResolvedValue([]);
  const runbookAction = {
    ...createNoopTable(),
    create: runbookActionCreate,
  };
  const investigationSession = {
    ...createNoopTable(),
    create: investigationSessionCreate,
    deleteMany: investigationSessionDeleteMany,
    findMany: investigationSessionFindMany,
  };
  const db = {
    legacyImportLedger: createNoopTable(),
    incidentThread: createNoopTable(),
    runbook: createNoopTable(),
    runbookAction,
    investigationSession,
    investigationTraceEntry: createNoopTable(),
    investigationToolRun: createNoopTable(),
    investigationReport: createNoopTable(),
    $queryRawUnsafe: vi.fn().mockResolvedValue([]),
    $executeRawUnsafe: vi.fn().mockResolvedValue(undefined),
    $executeBatch: vi.fn().mockResolvedValue(undefined),
    $queryRawInWorker: vi.fn().mockResolvedValue([]),
  } satisfies DesktopStateDatabase;

  return {
    db,
    runbookActionCreate,
    investigationSessionCreate,
    investigationSessionDeleteMany,
    investigationSessionFindMany,
  };
}

describe("desktop state handlers", () => {
  it("round-trips plugin runbook action fields through syncRunbooks storage columns", async () => {
    const { db, runbookActionCreate } = createDesktopStateDatabase();
    const handlers = createDesktopStateHandlers(db);

    await expect(
      handlers["desktopState:syncRunbooks"]({
        runbooks: [
          {
            id: "runbook-1",
            title: "Plugin runbook",
            description: "",
            revisionNumber: 1,
            createdAt: "2026-06-01T00:00:00.000Z",
            updatedAt: "2026-06-01T00:00:00.000Z",
            actions: [
              {
                id: "action-1",
                type: "plugin",
                title: "List GitHub issues",
                pluginId: "github",
                pluginActionId: "list_issues",
                pluginInput: "{\"repo\":\"bitsentry\"}",
                pluginAuth: "{\"token\":\"${globals.github_token}\"}",
              },
            ],
          },
        ],
      }),
    ).resolves.toEqual({ ok: true, count: 1 });

    const dataMatch: unknown = expect.objectContaining({
      type: "plugin",
      sourceId: "github",
      query: "list_issues",
      body: "{\"repo\":\"bitsentry\"}",
      url: "{\"token\":\"${globals.github_token}\"}",
    });
    expect(runbookActionCreate).toHaveBeenCalledWith({ data: dataMatch });
  });

  it("omits empty plugin auth after state bootstrap round-trip", async () => {
    const { db, runbookActionCreate } = createDesktopStateDatabase();
    const storedActions: Array<JsonObject> = [];
    const runbookRow = {
      id: "runbook-empty-auth",
      title: "Empty auth runbook",
      description: "",
      revisionNumber: 1,
      createdAt: "2026-06-01T00:00:00.000Z",
      updatedAt: "2026-06-01T00:00:00.000Z",
      deletedAt: null,
    };
    const runbookActionFindMany = db.runbookAction.findMany as ReturnType<typeof vi.fn>;
    const runbookFindMany = db.runbook.findMany as ReturnType<typeof vi.fn>;

    runbookActionCreate.mockImplementation(({ data }: { data: JsonObject }) => {
      storedActions.push(data);
      return data;
    });
    runbookActionFindMany.mockImplementation(async () => storedActions);
    runbookFindMany.mockImplementation(async () => [runbookRow]);

    const handlers = createDesktopStateHandlers(db);
    const snapshot = (await handlers["desktopState:bootstrap"]({
      incidents: [],
      runbooks: [
        {
          id: runbookRow.id,
          title: runbookRow.title,
          description: runbookRow.description,
          revisionNumber: runbookRow.revisionNumber,
          createdAt: runbookRow.createdAt,
          updatedAt: runbookRow.updatedAt,
          actions: [
            {
              id: "action-empty-auth",
              type: "plugin",
              title: "Query GitHub issues",
              pluginId: "github",
              pluginActionId: "list_issues",
              pluginInput: '{"owner":"bitsentry-ai","repo":"api"}',
              pluginAuth: "",
            },
          ],
        },
      ],
      results: [],
    })) as {
      runbooks: Array<{
        actions: Array<{ pluginAuth?: string }>;
      }>;
    };

    expect(storedActions[0]).toMatchObject({ url: null });
    expect(snapshot.runbooks[0]?.actions[0]?.pluginAuth).toBeUndefined();
  });

  it("empties the window storage once and keeps its settings through a crash", async () => {
    const { db } = createDesktopStateDatabase();
    let waiting: JsonObject | null = null;
    db.legacyImportLedger.findUnique.mockImplementation(async ({ where }: { where: { key: string } }) => where.key === "window-storage" ? waiting : { key: where.key });
    db.legacyImportLedger.upsert.mockImplementation(async ({ create }: { create: JsonObject }) => { if (create.key === "window-storage") waiting = create; });
    const clearWindowStorage = vi.fn().mockResolvedValue(undefined);
    const bootstrap = createDesktopStateHandlers({ ...db, clearWindowStorage })["desktopState:bootstrap"];
    const start = async (windowStorage: Record<string, string>) =>
      (await bootstrap({ runbooks: [], results: [], windowStorage }) as { windowStorage?: Record<string, string> }).windowStorage;

    await start({ theme: "dark" });
    const restored = await start({});
    expect(restored).toMatchObject({ theme: "dark" });
    expect(await start(restored ?? {})).toBeUndefined();
    expect(clearWindowStorage).toHaveBeenCalledTimes(2);
  });

  it.each(["running", "completed"] as const)(
    "does not replace a main-process-owned %s execution with renderer cache",
    async (status) => {
      const {
        db,
        investigationSessionCreate,
        investigationSessionDeleteMany,
        investigationSessionFindMany,
      } = createDesktopStateDatabase();
      investigationSessionFindMany.mockResolvedValue([{
        id: "result-1",
        executionId: "execution-1",
        status,
        executionSnapshotJson: JSON.stringify({
          executionId: "execution-1",
          status,
        }),
      }]);
      const handlers = createDesktopStateHandlers(db);

      await expect(
        handlers["desktopState:syncResults"]({
          results: [
            {
              id: "result-1",
              executionId: "execution-1",
              runbookId: "runbook-1",
              runbookTitle: "Sentry Desktop Error Check",
              status: "running",
              startedAt: "2026-07-31T00:22:26.394Z",
              prompt: "",
            },
          ],
          resultTraces: {
            "result-1": {
              execution: {
                executionId: "execution-1",
                status: "running",
              },
            },
          },
        }),
      ).resolves.toEqual({ ok: true, count: 1 });

      expect(investigationSessionDeleteMany).not.toHaveBeenCalled();
      expect(investigationSessionCreate).not.toHaveBeenCalled();
    },
  );
});
