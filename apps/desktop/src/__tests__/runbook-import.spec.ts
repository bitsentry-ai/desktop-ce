import type { CreateArgs, DbRow, FindManyArgs, FindUniqueArgs } from "@bitsentry-ce/core/features/desktop/desktop-database-client";
import { afterEach, describe, expect, it, vi, type MockedFunction } from "vitest";

import type { DesktopRunbookExportArtifactV1 } from "@bitsentry-ce/core/features/runbooks/desktop-runbook-ce.types";
import { createDesktopYamlRunbookHandlers as createRunbookHandlers } from "@bitsentry-ce/core/features/runbooks/create-desktop-yaml-runbook-handlers";
import {
  DesktopRunbookStore as RunbookStore,
  type DesktopRunbookStoreGlobalVariablesService,
} from "@bitsentry-ce/core/features/runbooks/desktop-runbook.store";
import type { DesktopRunbookHandlersDatabase } from "@bitsentry-ce/core/features/runbooks/create-desktop-runbook-handlers";

type MockedDesktopRunbookDatabase = {
  [K in Exclude<keyof DesktopRunbookHandlersDatabase, "secretVault">]: DesktopRunbookHandlersDatabase[K] extends (
    ...args: never[]
  ) => Promise<infer _Result>
    ? MockedFunction<DesktopRunbookHandlersDatabase[K]>
    : {
        [M in keyof DesktopRunbookHandlersDatabase[K]]: DesktopRunbookHandlersDatabase[K][M] extends (
          ...args: never[]
        ) => Promise<infer _Result>
          ? MockedFunction<DesktopRunbookHandlersDatabase[K][M]>
          : DesktopRunbookHandlersDatabase[K][M];
      };
};

type DesktopRunbookDbOverrides = {
  [K in "runbook" | "runbookAction" | "errorSource" | "auditLog"]?: Partial<
    MockedDesktopRunbookDatabase[K]
  >;
};

function createDb(
  overrides: DesktopRunbookDbOverrides = {},
): MockedDesktopRunbookDatabase {
  return {
    runbook: {
      findUnique: vi.fn(async () => null),
      findFirst: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
      count: vi.fn(async () => 0),
      create: vi.fn(async ({ data }) => data),
      update: vi.fn(async ({ data }) => data),
      updateMany: vi.fn(async () => ({ count: 0 })),
      delete: vi.fn(async () => ({})),
      deleteMany: vi.fn(async () => ({ count: 0 })),
      upsert: vi.fn(async ({ create }) => create),
      ...overrides.runbook,
    },
    runbookAction: {
      findUnique: vi.fn(async () => null),
      findFirst: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
      count: vi.fn(async () => 0),
      create: vi.fn(async ({ data }) => data),
      update: vi.fn(async ({ data }) => data),
      updateMany: vi.fn(async () => ({ count: 0 })),
      delete: vi.fn(async () => ({})),
      deleteMany: vi.fn(async () => ({ count: 0 })),
      upsert: vi.fn(async ({ create }) => create),
      ...overrides.runbookAction,
    },
    errorSource: {
      findUnique: vi.fn(async () => null),
      findFirst: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
      count: vi.fn(async () => 0),
      create: vi.fn(async ({ data }) => data),
      update: vi.fn(async ({ data }) => data),
      updateMany: vi.fn(async () => ({ count: 0 })),
      delete: vi.fn(async () => ({})),
      deleteMany: vi.fn(async () => ({ count: 0 })),
      upsert: vi.fn(async ({ create }) => create),
      ...overrides.errorSource,
    },
    auditLog: {
      create: vi.fn(async () => ({})),
      ...overrides.auditLog,
    },
    $executeRawUnsafe: vi.fn(async () => null),
  } satisfies DesktopRunbookHandlersDatabase;
}

function createGlobalVariablesService(): DesktopRunbookStoreGlobalVariablesService {
  return {
    list: vi.fn(async () => []),
    create: vi.fn(async (input) => ({
      ...input,
      id: "global-1",
      scope: { product: "bitsentry-desktop", owner: "local_app" },
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    })),
  };
}

function createStore(
  dbOverrides?: DesktopRunbookDbOverrides,
  errorSourceCredentialsStore?: {
    get: (sourceId: string) => Promise<{ accessToken: string | null; refreshToken: string | null }>;
    set: (sourceId: string, credentials: { accessToken: string | null; refreshToken: string | null }) => Promise<void>;
    clear: (sourceId: string) => Promise<void>;
  },
) {
  const db = createDb(dbOverrides);
  const globalVariablesService = createGlobalVariablesService();

  return {
    db,
    store: new RunbookStore(
      db,
      globalVariablesService,
      errorSourceCredentialsStore,
    ),
  };
}

describe("RunbookStore exportRunbooks", () => {
  it("exports redacted credential metadata from encrypted storage", async () => {
    const credentialsStore = {
      get: vi.fn().mockResolvedValue({
        accessToken: "stored-access-token",
        refreshToken: "stored-refresh-token",
      }),
      set: vi.fn().mockResolvedValue(undefined),
      clear: vi.fn().mockResolvedValue(undefined),
    };
    const source = {
      id: "source-1",
      sourceType: "sentry",
      name: "Sentry",
      accessTokenRef: null,
      refreshTokenRef: null,
      expiresAt: null,
      grantedScopes: JSON.stringify([]),
      configuration: JSON.stringify({ organization: "bitsentry" }),
      logLevelThreshold: "error",
      additionalMetadata: JSON.stringify({ pluginId: "sentry" }),
      syncEnabled: true,
      autoDiagnosisEnabled: false,
      lastSyncAt: null,
      lastSyncStatus: null,
      lastSyncError: null,
      createdAt: "2026-05-31T00:00:00.000Z",
      updatedAt: "2026-05-31T00:00:00.000Z",
    };
    const { store } = createStore(
      {
        runbook: {
          findUnique: vi.fn(async () => ({
            id: "runbook-1",
            title: "Sentry triage",
            description: "",
            revisionNumber: 1,
            createdAt: "2026-05-31T00:00:00.000Z",
            updatedAt: "2026-05-31T00:00:00.000Z",
          })),
        },
        runbookAction: {
          findMany: vi.fn(async () => [
            {
              id: "action-1",
              runbookId: "runbook-1",
              sortOrder: 0,
              type: "external_source",
              title: "Query Sentry",
              query: "is:unresolved",
              sourceId: "source-1",
            },
          ]),
        },
        errorSource: {
          findUnique: vi.fn(async () => source),
        },
      },
      credentialsStore,
    );

    const artifact = await store.exportRunbooks({ ids: ["runbook-1"] });
    const exportedSource = artifact.externalSources?.[0];

    expect(exportedSource).toMatchObject({
      ref: "sentry",
      credentialsRedacted: true,
      credentials: {
        authToken: "",
        refreshToken: "",
      },
    });
    expect(JSON.stringify(artifact)).not.toContain("stored-access-token");
    expect(JSON.stringify(artifact)).not.toContain("stored-refresh-token");
  });
});

describe("RunbookStore list", () => {
  it("returns every runbook with its own actions in sortOrder from one action query", async () => {
    const runbookRow = (id: string) => ({
      id,
      title: id,
      revisionNumber: 1,
      createdAt: "2026-05-31T00:00:00.000Z",
      updatedAt: "2026-05-31T00:00:00.000Z",
    });
    const actionRow = (id: string, runbookId: string, sortOrder: number) => ({
      id,
      runbookId,
      sortOrder,
      type: "shell",
      title: id,
      command: "true",
    });
    const actionFindMany = vi.fn(async () => [
      actionRow("a-first", "runbook-a", 0),
      actionRow("b-only", "runbook-b", 0),
      actionRow("a-second", "runbook-a", 1),
    ]);
    const { store } = createStore({
      runbook: { findMany: vi.fn(async () => [runbookRow("runbook-a"), runbookRow("runbook-b"), runbookRow("runbook-c")]) },
      runbookAction: { findMany: actionFindMany },
    });

    const runbooks = await store.list();

    expect(runbooks.map((runbook) => [runbook.id, runbook.actions.map((action) => action.id)])).toEqual([
      ["runbook-a", ["a-first", "a-second"]],
      ["runbook-b", ["b-only"]],
      ["runbook-c", []],
    ]);
  });
});

describe("RunbookStore importRunbooks", () => {
  it("imports a duplicate copy when actions match an existing runbook by fingerprint", async () => {
    const existingRunbookId = "runbook-existing";
    const action = {
      id: "action-existing",
      runbookId: existingRunbookId,
      sortOrder: 0,
      type: "shell",
      title: "Check disk",
      command: "df -h",
    };
    const { store } = createStore({
      runbook: {
        findMany: vi.fn(async () => [
          {
            id: existingRunbookId,
            title: "Server health",
            description: "",
            revisionNumber: 1,
            createdAt: "2026-05-31T00:00:00.000Z",
            updatedAt: "2026-05-31T00:00:00.000Z",
          },
        ]),
      },
      runbookAction: {
        findMany: vi.fn(async (args?: FindManyArgs) => {
          const filter = args?.where?.runbookId;
          if (filter === null || typeof filter !== "object" || filter instanceof Date || Array.isArray(filter) || !("in" in filter) || !Array.isArray(filter.in)) return [];
          return filter.in.includes(existingRunbookId) ? [action] : [];
        }),
      },
    });
    const artifact: DesktopRunbookExportArtifactV1 = {
      format: "bitsentry.runbooks.export",
      version: 1,
      exportedAt: "2026-05-31T00:00:00.000Z",
      runbooks: [
        {
          title: "Server health",
          actions: [
            {
              type: "shell",
              title: "Check disk",
              command: "df -h",
            },
          ],
        },
      ],
    };

    const summary = await store.importRunbooks({
      artifact,
      options: { dryRun: true },
    });

    expect(summary).toMatchObject({
      imported: 1,
      skipped: 0,
      failed: 0,
    });
    expect(summary.results[0]).toMatchObject({
      status: "imported",
      title: "Server health (imported)",
    });
  });

  it("skips matching runbook fingerprints when conflictPolicy is skip", async () => {
    const existingRunbookId = "runbook-existing";
    const action = {
      id: "action-existing",
      runbookId: existingRunbookId,
      sortOrder: 0,
      type: "shell",
      title: "Check disk",
      command: "df -h",
    };
    const { store } = createStore({
      runbook: {
        findMany: vi.fn(async () => [
          {
            id: existingRunbookId,
            title: "Server health",
            description: "",
            revisionNumber: 1,
            createdAt: "2026-05-31T00:00:00.000Z",
            updatedAt: "2026-05-31T00:00:00.000Z",
          },
        ]),
      },
      runbookAction: {
        findMany: vi.fn(async (args?: FindManyArgs) => {
          const filter = args?.where?.runbookId;
          if (filter === null || typeof filter !== "object" || filter instanceof Date || Array.isArray(filter) || !("in" in filter) || !Array.isArray(filter.in)) return [];
          return filter.in.includes(existingRunbookId) ? [action] : [];
        }),
      },
    });
    const artifact: DesktopRunbookExportArtifactV1 = {
      format: "bitsentry.runbooks.export",
      version: 1,
      exportedAt: "2026-05-31T00:00:00.000Z",
      runbooks: [
        {
          title: "Server health",
          actions: [
            {
              type: "shell",
              title: "Check disk",
              command: "df -h",
            },
          ],
        },
      ],
    };

    const summary = await store.importRunbooks({
      artifact,
      options: { conflictPolicy: "skip", dryRun: true },
    });

    expect(summary).toMatchObject({
      imported: 0,
      skipped: 1,
      failed: 0,
    });
    expect(summary.results[0]).toMatchObject({
      status: "skipped",
      runbookId: existingRunbookId,
      reason: 'same runbook actions already exist in "Server health"',
    });
  });

  it("includes plugin action fields in skip-conflict fingerprints", async () => {
    const existingRunbookId = "runbook-existing-plugin";
    const action = {
      id: "action-existing-plugin",
      runbookId: existingRunbookId,
      sortOrder: 0,
      type: "plugin",
      title: "Query GitHub issues",
      sourceId: "github",
      query: "list_issues",
      body: '{"owner":"bitsentry-ai","repo":"desktop"}',
      url: '{"token":"${globals.github_token}"}',
    };
    const { store } = createStore({
      runbook: {
        findMany: vi.fn(async () => [
          {
            id: existingRunbookId,
            title: "Existing plugin runbook",
            description: "",
            revisionNumber: 1,
            createdAt: "2026-05-31T00:00:00.000Z",
            updatedAt: "2026-05-31T00:00:00.000Z",
          },
        ]),
      },
      runbookAction: {
        findMany: vi.fn(async (args?: FindManyArgs) => {
          const filter = args?.where?.runbookId;
          if (filter === null || typeof filter !== "object" || filter instanceof Date || Array.isArray(filter) || !("in" in filter) || !Array.isArray(filter.in)) return [];
          return filter.in.includes(existingRunbookId) ? [action] : [];
        }),
      },
    });
    const artifact: DesktopRunbookExportArtifactV1 = {
      format: "bitsentry.runbooks.export",
      version: 1,
      exportedAt: "2026-05-31T00:00:00.000Z",
      runbooks: [
        {
          title: "Plugin runbook",
          actions: [
            {
              type: "plugin",
              title: "Query GitHub issues",
              pluginId: "github",
              pluginActionId: "list_issues",
              pluginInput: '{"owner":"bitsentry-ai","repo":"api"}',
              pluginAuth: '{"token":"${globals.github_token}"}',
            },
          ],
        },
      ],
    };

    const summary = await store.importRunbooks({
      artifact,
      options: { conflictPolicy: "skip", dryRun: true },
    });

    expect(summary).toMatchObject({
      imported: 1,
      skipped: 0,
      failed: 0,
    });
    expect(summary.results[0]).toMatchObject({
      status: "imported",
      title: "Plugin runbook",
    });
  });

  it("omits empty plugin auth after import round-trip", async () => {
    const storedRunbooks: Array<DbRow> = [];
    const storedActions: Array<DbRow> = [];
    const { store } = createStore({
      runbook: {
        findMany: vi.fn(async () => storedRunbooks),
        findUnique: vi.fn(async ({ where }: FindUniqueArgs) =>
          storedRunbooks.find((runbook) => runbook.id === where.id) ?? null),
        create: vi.fn(async ({ data }: CreateArgs) => {
          const row = { deletedAt: null, ...data };
          storedRunbooks.push(row);
          return row;
        }),
      },
      runbookAction: {
        findMany: vi.fn(async (args?: FindManyArgs) =>
          storedActions.filter((action) => action.runbookId === args?.where?.runbookId)),
        create: vi.fn(async ({ data }: CreateArgs) => {
          storedActions.push(data);
          return data;
        }),
      },
    });
    const artifact: DesktopRunbookExportArtifactV1 = {
      format: "bitsentry.runbooks.export",
      version: 1,
      exportedAt: "2026-05-31T00:00:00.000Z",
      runbooks: [
        {
          title: "Empty auth runbook",
          actions: [
            {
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
    };

    const summary = await store.importRunbooks({
      artifact,
      options: { dryRun: false },
    });

    expect(summary).toMatchObject({ imported: 1, skipped: 0, failed: 0 });
    expect(storedActions[0]).toMatchObject({ url: null });
    const imported = await store.get(String(storedRunbooks[0].id));
    expect(imported?.actions[0]?.pluginAuth).toBeUndefined();
  });

  it("seals a step login, leaves it out of the export and says so on import", async () => {
    const rows: DbRow[] = [];
    const runbook = { id: "runbook-1", title: "Login runbook", description: "", revisionNumber: 1, deletedAt: null, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" };
    const { store, db } = createStore({
      runbook: { findUnique: vi.fn(async () => runbook), findMany: vi.fn(async () => [runbook]) },
      runbookAction: {
        findMany: vi.fn(async () => rows),
        create: vi.fn(async ({ data }: CreateArgs) => { rows.push(data); return data; }),
      },
    });
    Object.assign(db, { secretVault: { sealPayload: async () => "keyring:v1:c2VhbGVk", openPayload: vi.fn() } });

    const action = { id: "action-1", type: "plugin" as const, title: "Query", pluginId: "github", pluginActionId: "list_issues", pluginInput: "{}", pluginAuth: '{"baseUrl":"https://example.test","token":"fake-secret-1"}' };
    await store.updateActions({ runbookId: runbook.id, actions: [action] });
    expect(JSON.parse(String(rows[0].url))).toEqual({ baseUrl: "https://example.test", token: "keyring:v1:c2VhbGVk" });

    const artifact = await store.exportRunbooks({ ids: [runbook.id] });
    expect(JSON.stringify(artifact)).not.toContain("keyring:v1:");
    const summary = await store.importRunbooks({ artifact, options: { dryRun: true } });
    expect(JSON.stringify(summary)).toContain("Type it again in the step before you run it");
  });

  it("rejects external source actions that reference an undefined artifact sourceRef", async () => {
    const { store } = createStore();
    const artifact: DesktopRunbookExportArtifactV1 = {
      format: "bitsentry.runbooks.export",
      version: 1,
      exportedAt: "2026-05-31T00:00:00.000Z",
      runbooks: [
        {
          title: "Retrieve issues",
          actions: [
            {
              type: "external_source",
              title: "Query GitHub issues",
              query: "is:issue is:open",
              sourceRef: "jagad",
            },
          ],
        },
      ],
      externalSources: [
        {
          ref: "other",
          sourceType: "github",
          name: "Other",
          configuration: {
            owner: "other",
            repo: "issues",
          },
        },
      ],
    };

    await expect(
      store.importRunbooks({
        artifact,
        options: { dryRun: true },
      }),
    ).rejects.toThrow(
      'External Source action "Query GitHub issues" references sourceRef "jagad" but the import YAML does not define it under externalSources.',
    );
  });

  it("reuses an existing matching external source even when YAML credentials are blank", async () => {
    const existingSourceId = "source-existing";
    const { store, db } = createStore({
      errorSource: {
        findMany: vi.fn(async () => [
          {
            id: existingSourceId,
            sourceType: "github",
            name: "Jagad GitHub",
            accessTokenRef: "stored-token",
            refreshTokenRef: null,
            expiresAt: null,
            grantedScopes: "[]",
            configuration: JSON.stringify({
              owner: "jagad",
              repo: "api",
            }),
            logLevelThreshold: "error",
            additionalMetadata: null,
            syncEnabled: false,
            autoDiagnosisEnabled: false,
            lastSyncAt: null,
            lastSyncStatus: null,
            lastSyncError: null,
            createdAt: "2026-05-31T00:00:00.000Z",
            updatedAt: "2026-05-31T00:00:00.000Z",
          },
        ]),
      },
    });

    const artifact: DesktopRunbookExportArtifactV1 = {
      format: "bitsentry.runbooks.export",
      version: 1,
      exportedAt: "2026-05-31T00:00:00.000Z",
      runbooks: [
        {
          title: "Retrieve issues from Jagad",
          actions: [
            {
              type: "external_source",
              title: "Query GitHub issues",
              query: "is:issue is:open label:backend",
              sourceRef: "jagad",
              sourceName: "Jagad GitHub",
              sourceType: "github",
            },
          ],
        },
      ],
      externalSources: [
        {
          ref: "jagad",
          sourceType: "github",
          name: "Jagad GitHub",
          configuration: {
            owner: "jagad",
            repo: "api",
          },
          credentials: {
            authToken: "",
          },
          credentialsRedacted: true,
        },
      ],
    };

    const summary = await store.importRunbooks({
      artifact,
      options: { dryRun: false },
    });

    expect(summary).toMatchObject({
      imported: 1,
      skipped: 0,
      failed: 0,
    });
    expect(
      db.errorSource.create as ReturnType<typeof vi.fn>,
    ).not.toHaveBeenCalled();
    const [createRunbookActionCall] = db.runbookAction.create.mock.calls;
    expect(createRunbookActionCall[0]).toMatchObject({
      data: {
        sourceId: existingSourceId,
      },
    });
  });

  it("imports external sources without plugin-specific auth enforcement", async () => {
    const { store, db } = createStore();
    const artifact: DesktopRunbookExportArtifactV1 = {
      format: "bitsentry.runbooks.export",
      version: 1,
      exportedAt: "2026-05-31T00:00:00.000Z",
      runbooks: [
        {
          title: "Retrieve issues from Jagad",
          actions: [
            {
              type: "external_source",
              title: "Query GitHub issues",
              query: "is:issue is:open label:backend",
              sourceRef: "jagad",
              sourceName: "Jagad GitHub",
              sourceType: "github",
            },
          ],
        },
      ],
      externalSources: [
        {
          ref: "jagad",
          sourceType: "github",
          name: "Jagad GitHub",
          configuration: {
            owner: "jagad",
            repo: "api",
          },
        },
      ],
    };

    const summary = await store.importRunbooks({
      artifact,
      options: { dryRun: false },
    });

    expect(summary).toMatchObject({
      imported: 1,
      skipped: 0,
      failed: 0,
    });
    const [createSourceCall] = db.errorSource.create.mock.calls;
    expect(createSourceCall[0].data).toMatchObject({
      sourceType: "github",
      name: "Jagad GitHub",
      accessTokenRef: null,
      refreshTokenRef: null,
    });
    const [createRunbookActionCall] = db.runbookAction.create.mock.calls;
    expect(createRunbookActionCall[0]).toMatchObject({
      data: {
        sourceId: createSourceCall[0].data.id,
      },
    });
  });

  it("stores imported external-source credentials outside the SQLite row", async () => {
    const credentialsStore = {
      get: vi.fn(),
      set: vi.fn().mockResolvedValue(undefined),
      clear: vi.fn().mockResolvedValue(undefined),
    };
    const { store, db } = createStore(undefined, credentialsStore);
    const artifact: DesktopRunbookExportArtifactV1 = {
      format: "bitsentry.runbooks.export",
      version: 1,
      exportedAt: "2026-05-31T00:00:00.000Z",
      runbooks: [
        {
          title: "Query imported Sentry source",
          actions: [
            {
              type: "external_source",
              title: "Query Sentry",
              query: "is:unresolved",
              sourceRef: "jagad",
            },
          ],
        },
      ],
      externalSources: [
        {
          ref: "jagad",
          sourceType: "sentry",
          name: "Jagad Sentry",
          configuration: {},
          credentials: { authToken: "import-token" },
        },
      ],
    };

    await store.importRunbooks({ artifact, options: { dryRun: false } });

    expect(credentialsStore.set).toHaveBeenCalledWith(expect.any(String), {
      accessToken: "import-token",
      refreshToken: null,
    });
    const [createSourceCall] = db.errorSource.create.mock.calls;
    expect(createSourceCall[0].data).toMatchObject({
      accessTokenRef: null,
      refreshTokenRef: null,
    });
  });

  it("rejects external source actions that omit sourceRef", async () => {
    const { store } = createStore();
    const artifact: DesktopRunbookExportArtifactV1 = {
      format: "bitsentry.runbooks.export",
      version: 1,
      exportedAt: "2026-05-31T00:00:00.000Z",
      runbooks: [
        {
          title: "Retrieve issues",
          actions: [
            {
              type: "external_source",
              title: "Query GitHub issues",
              query: "is:issue is:open",
            },
          ],
        },
      ],
      externalSources: [
        {
          ref: "jagad",
          sourceType: "github",
          name: "Jagad GitHub",
          configuration: {
            owner: "jagad",
            repo: "api",
          },
          credentials: {
            authToken: "",
          },
        },
      ],
    };

    await expect(
      store.importRunbooks({
        artifact,
        options: { dryRun: true },
      }),
    ).rejects.toThrow(
      'External Source action "Query GitHub issues" is missing sourceRef in the import YAML.',
    );
  });
});

describe("Runbook import handlers", () => {
  it("passes encrypted credential storage to the IPC import store", async () => {
    const db = createDb();
    const credentialsStore = {
      get: vi.fn(),
      set: vi.fn().mockResolvedValue(undefined),
      clear: vi.fn().mockResolvedValue(undefined),
    };
    const handlers = createRunbookHandlers(
      db as never,
      {
        executionService: {} as never,
        globalVariablesService: { list: vi.fn(async () => []) } as never,
        errorSourceCredentialsStore: credentialsStore,
      },
      { edition: "ce" },
    );

    await handlers["runbooks:import"]({
      artifact: {
        format: "bitsentry.runbooks.export",
        version: 1,
        exportedAt: "2026-06-15T00:00:00.000Z",
        runbooks: [
          {
            title: "Imported Sentry triage",
            actions: [
              {
                type: "external_source",
                title: "Query Sentry",
                query: "is:unresolved",
                sourceRef: "sentry",
                sourceType: "sentry",
              },
            ],
          },
        ],
        externalSources: [
          {
            ref: "sentry",
            sourceType: "sentry",
            name: "Sentry",
            configuration: {},
            credentials: { authToken: "imported-token" },
          },
        ],
      },
      options: { dryRun: false },
    });

    expect(credentialsStore.set).toHaveBeenCalledWith(expect.any(String), {
      accessToken: "imported-token",
      refreshToken: null,
    });
    const createCall = (db.errorSource.create as ReturnType<typeof vi.fn>).mock
      .calls[0]?.[0];
    expect(createCall?.data).toMatchObject({
      accessTokenRef: null,
      refreshTokenRef: null,
    });
  });

  it("starts GUI executions through the runbook gateway", async () => {
    const db = createDb({
      auditLog: { create: vi.fn(async () => ({})) },
    });
    const executionService = {
      start: vi.fn(),
      get: vi.fn(),
      cancel: vi.fn(),
    };
    const runbookGateway = {
      start: vi.fn(async (request: { source: string; runbookId: string }) => {
        if (request.source !== "manual" || request.runbookId !== "rb-gui") {
          throw new Error("Unexpected GUI execution request");
        }
        return {
          executionId: "10000000-0000-4000-8000-000000000001",
          resultId: "result-gui",
        };
      }),
      get: vi.fn(),
      cancel: vi.fn(),
    };
    const handlers = createRunbookHandlers(
      db as never,
      {
        executionService: executionService as never,
        globalVariablesService: { list: vi.fn(async () => []) } as never,
      },
      { edition: "ce", runbookGateway: runbookGateway as never },
    );

    await expect(
      handlers["runbooks:execute"]({
        runbookId: "rb-gui",
        incidentThreadId: "incident-gui",
        requestKey: "renderer-action-1",
      }),
    ).resolves.toMatchObject({
      executionId: "10000000-0000-4000-8000-000000000001",
      resultId: "result-gui",
    });
  });

  describe("a revision-checked run without a runbook gateway", () => {
    afterEach(() => { vi.restoreAllMocks(); });

    const setup = (storedRevision: number) => {
      vi.spyOn(RunbookStore.prototype, "getRunbookOrThrow").mockResolvedValue({
        id: "rb-gui", title: "Reviewed", description: "", revisionNumber: storedRevision, actions: [],
        createdAt: "2026-09-30T00:00:00.000Z", updatedAt: "2026-09-30T00:00:00.000Z",
      } as never);
      const executionService = { start: vi.fn(async () => ({ executionId: "exec-1", resultId: "result-1" })), get: vi.fn(), cancel: vi.fn() };
      const handlers = createRunbookHandlers(
        createDb({ auditLog: { create: vi.fn(async () => ({})) } }) as never,
        { executionService: executionService as never, globalVariablesService: { list: vi.fn(async () => []) } as never },
        { edition: "ce" },
      );
      return { executionService, handlers };
    };

    it("starts the run when the stored revision is the one that was reviewed", async () => {
      const { executionService, handlers } = setup(3);

      await expect(handlers["runbooks:execute"]({ runbookId: "rb-gui", expectedRevisionNumber: 3, incidentThreadId: "thread-1" })).resolves.toMatchObject({ executionId: "exec-1" });
      expect(executionService.start).toHaveBeenCalledTimes(1);
    });

    it("refuses, and starts nothing, when the runbook was edited after review", async () => {
      const { executionService, handlers } = setup(4);

      await expect(handlers["runbooks:execute"]({ runbookId: "rb-gui", expectedRevisionNumber: 3 })).rejects.toThrow("changed after it was reviewed");
      expect(executionService.start).not.toHaveBeenCalled();
    });
  });

  it("rejects Pro-only LLM providers in CE imports", async () => {
    const db = createDb();
    const executionService = {};
    const globalVariablesService = {
      list: vi.fn(async () => []),
    };
    const handlers = createRunbookHandlers(
      db as never,
      {
        executionService: executionService as never,
        globalVariablesService: globalVariablesService as never,
      },
      { edition: "ce" },
    );

    await expect(
      handlers["runbooks:import"]({
        artifact: {
          format: "bitsentry.runbooks.export",
          version: 1,
          exportedAt: "2026-06-15T00:00:00.000Z",
          runbooks: [
            {
              title: "Kanye Rest",
              actions: [
                {
                  type: "llm",
                  title: "What did kanye say?",
                  prompt: "Make a philosophical break down of what Kanye said.",
                  llmProviderKey: "groq",
                  llmModel: "openai/gpt-oss-20b",
                },
              ],
            },
          ],
        },
        options: { dryRun: true },
      }),
    ).rejects.toThrow(
      'Runbook "Kanye Rest" action "What did kanye say?" uses unsupported LLM provider "groq". Supported providers: claude_code, codex, opencode, antigravity.',
    );
  });

  it("imports antigravity CLI provider actions through the handler", async () => {
    const db = createDb();
    const executionService = {};
    const globalVariablesService = {
      list: vi.fn(async () => []),
    };
    const handlers = createRunbookHandlers(
      db as never,
      {
        executionService: executionService as never,
        globalVariablesService: globalVariablesService as never,
      },
    );

    await expect(
      handlers["runbooks:import"]({
        artifact: {
          format: "bitsentry.runbooks.export",
          version: 1,
          exportedAt: "2026-06-15T00:00:00.000Z",
          runbooks: [
            {
              title: "Local CLI Providers Test Suite",
              actions: [
                {
                  type: "llm",
                  title: "antigravity test-action",
                  prompt: "Reply OK",
                  llmProviderKey: "antigravity",
                },
              ],
            },
          ],
        },
        options: { dryRun: true },
      }),
    ).resolves.toMatchObject({
      imported: 1,
      skipped: 0,
      failed: 0,
      results: [expect.objectContaining({ status: "imported" })],
    });
  });

  it("still imports retired cursor actions so old exports keep loading", async () => {
    const db = createDb();
    const executionService = {};
    const globalVariablesService = {
      list: vi.fn(async () => []),
    };
    const handlers = createRunbookHandlers(
      db as never,
      {
        executionService: executionService as never,
        globalVariablesService: globalVariablesService as never,
      },
    );

    await expect(
      handlers["runbooks:import"]({
        artifact: {
          format: "bitsentry.runbooks.export",
          version: 1,
          exportedAt: "2026-06-15T00:00:00.000Z",
          runbooks: [
            {
              title: "Local CLI Providers Test Suite",
              actions: [
                {
                  type: "llm",
                  title: "cursor test-action",
                  prompt: "Reply OK",
                  llmProviderKey: "cursor",
                },
              ],
            },
          ],
        },
        options: { dryRun: true },
      }),
    ).resolves.toMatchObject({
      imported: 1,
      skipped: 0,
      failed: 0,
      results: [expect.objectContaining({ status: "imported" })],
    });
  });
});


it("rejects stage-less canonical diagnosis in both store write paths before writes", async () => {
  const { store, db } = createStore({ runbook: { findUnique: vi.fn(async () => ({ id: "runbook", title: "Runbook" })) } });
  const action = { id: "action", type: "diagnosis", title: "Incomplete" };
  await expect(store.saveAction({ runbookId: "runbook", action })).rejects.toThrow("require a stage");
  await expect(store.updateActions({ runbookId: "runbook", actions: [action] })).rejects.toThrow("require a stage");
  expect(db.runbookAction.create).not.toHaveBeenCalled();
  expect(db.runbookAction.deleteMany).not.toHaveBeenCalled();
});
