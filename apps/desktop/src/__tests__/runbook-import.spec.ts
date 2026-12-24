import type { DbClient, DbRow } from "@bitsentry-ce/core/features/desktop/desktop-database-client";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { DesktopRunbookExportArtifactV1 } from "@bitsentry-ce/core/features/runbooks/desktop-runbook-ce.types";
import { createDesktopYamlRunbookHandlers as createRunbookHandlers } from "@bitsentry-ce/core/features/runbooks/create-desktop-yaml-runbook-handlers";
import {
  DesktopRunbookStore as RunbookStore,
  type DesktopRunbookStoreGlobalVariablesService,
} from "@bitsentry-ce/core/features/runbooks/desktop-runbook.store";
import { createMemoryDatabase } from "./helpers/createMemoryDatabase";

type Credentials = { accessToken: string | null; refreshToken: string | null };

const databases: DbClient[] = [];

afterEach(async () => {
  await Promise.all(databases.splice(0).map((db) => db.$disconnect()));
});

async function createDb(): Promise<DbClient> {
  const db = await createMemoryDatabase();
  databases.push(db);
  return db;
}

function createCredentialsStore() {
  const saved = new Map<string, Credentials>();
  return {
    saved,
    get: async (sourceId: string) => saved.get(sourceId) ?? { accessToken: null, refreshToken: null },
    set: async (sourceId: string, credentials: Credentials) => { saved.set(sourceId, credentials); },
    clear: async (sourceId: string) => { saved.delete(sourceId); },
  };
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

async function createStore(credentialsStore?: ReturnType<typeof createCredentialsStore>) {
  const db = await createDb();
  return { db, store: new RunbookStore(db, createGlobalVariablesService(), credentialsStore) };
}

function runbookRow(id: string, row: DbRow = {}): DbRow {
  return {
    id,
    title: id,
    description: "",
    revisionNumber: 1,
    createdAt: "2026-05-31T00:00:00.000Z",
    updatedAt: "2026-05-31T00:00:00.000Z",
    ...row,
  };
}

async function storeRunbook(db: DbClient, runbook: DbRow, actions: DbRow[] = []): Promise<void> {
  await db.runbook.create({ data: runbook });
  for (const action of actions) {
    await db.runbookAction.create({ data: { runbookId: runbook.id, ...action } });
  }
}

describe("RunbookStore exportRunbooks", () => {
  it("exports redacted credential metadata from encrypted storage", async () => {
    const credentialsStore = createCredentialsStore();
    await credentialsStore.set("source-1", {
      accessToken: "stored-access-token",
      refreshToken: "stored-refresh-token",
    });
    const { store, db } = await createStore(credentialsStore);
    await db.errorSource.create({
      data: {
        id: "source-1",
        sourceType: "sentry",
        name: "Sentry",
        configuration: JSON.stringify({ organization: "bitsentry" }),
        additionalMetadata: JSON.stringify({ pluginId: "sentry" }),
        logLevelThreshold: "error",
      },
    });
    await storeRunbook(db, runbookRow("runbook-1", { title: "Sentry triage" }), [
      {
        id: "action-1",
        sortOrder: 0,
        type: "external_source",
        title: "Query Sentry",
        query: "is:unresolved",
        sourceId: "source-1",
      },
    ]);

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
  it("returns every runbook, newest first, with its own actions in sortOrder", async () => {
    const actionRow = (id: string, sortOrder: number) => ({ id, sortOrder, type: "shell", title: id, command: "true" });
    const { store, db } = await createStore();
    // Dates and sort orders disagree with the ids and with the order the rows are stored in.
    await storeRunbook(db, runbookRow("runbook-a", { createdAt: "2026-05-29T00:00:00.000Z" }));
    await storeRunbook(db, runbookRow("runbook-b", { createdAt: "2026-05-31T00:00:00.000Z" }), [
      actionRow("step-a", 1),
      actionRow("step-b", 2),
      actionRow("step-c", 0),
    ]);
    await storeRunbook(db, runbookRow("runbook-c", { createdAt: "2026-05-30T00:00:00.000Z" }), [actionRow("only", 0)]);

    const runbooks = await store.list();

    expect(runbooks.map((runbook) => [runbook.id, runbook.actions.map((action) => action.id)])).toEqual([
      ["runbook-b", ["step-c", "step-a", "step-b"]],
      ["runbook-c", ["only"]],
      ["runbook-a", []],
    ]);
  });
});

describe("RunbookStore importRunbooks", () => {
  it("imports a duplicate copy when actions match an existing runbook by fingerprint", async () => {
    const { store, db } = await createStore();
    await storeRunbook(db, runbookRow("runbook-existing", { title: "Server health" }), [
      { id: "action-existing", sortOrder: 0, type: "shell", title: "Check disk", command: "df -h" },
    ]);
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
    const { store, db } = await createStore();
    await storeRunbook(db, runbookRow("runbook-existing", { title: "Server health" }), [
      { id: "action-existing", sortOrder: 0, type: "shell", title: "Check disk", command: "df -h" },
    ]);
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
      runbookId: "runbook-existing",
      reason: 'same runbook actions already exist in "Server health"',
    });
  });

  it("includes plugin action fields in skip-conflict fingerprints", async () => {
    const { store, db } = await createStore();
    await storeRunbook(db, runbookRow("runbook-existing-plugin", { title: "Existing plugin runbook" }), [
      {
        id: "action-existing-plugin",
        sortOrder: 0,
        type: "plugin",
        title: "Query GitHub issues",
        sourceId: "github",
        query: "list_issues",
        body: '{"owner":"bitsentry-ai","repo":"desktop"}',
        url: '{"token":"${globals.github_token}"}',
      },
    ]);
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
    const { store, db } = await createStore();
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
    const [storedAction] = await db.runbookAction.findMany();
    expect(storedAction).toMatchObject({ url: null });
    const imported = await store.get(String(storedAction.runbookId));
    expect(imported?.actions[0]?.pluginAuth).toBeUndefined();
  });

  it("seals a step login and leaves it out of the export", async () => {
    const { store, db } = await createStore();
    db.secretVault = { sealPayload: async () => "keyring:v1:c2VhbGVk", openPayload: async () => "fake-secret-1" };
    await storeRunbook(db, runbookRow("runbook-1", { title: "Login runbook" }));

    const action = { id: "action-1", type: "plugin" as const, title: "Query", pluginId: "github", pluginActionId: "list_issues", pluginInput: "{}", pluginAuth: '{"baseUrl":"https://example.test","token":"fake-secret-1"}' };
    await store.updateActions({ runbookId: "runbook-1", actions: [action] });
    const storedActions = await db.runbookAction.findMany();
    expect(JSON.parse(String(storedActions[0].url))).toEqual({ baseUrl: "https://example.test", token: "keyring:v1:c2VhbGVk" });
    expect(JSON.stringify(storedActions)).not.toContain("fake-secret-1");

    const artifact = await store.exportRunbooks({ ids: ["runbook-1"] });
    expect(JSON.stringify(artifact)).not.toContain("keyring:v1:");
    expect(JSON.stringify(artifact)).not.toContain("fake-secret-1");
  });

  it("rejects external source actions that reference an undefined artifact sourceRef", async () => {
    const { store } = await createStore();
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
    const { store, db } = await createStore();
    await db.errorSource.create({
      data: {
        id: "source-existing",
        sourceType: "github",
        name: "Jagad GitHub",
        accessTokenRef: "stored-token",
        configuration: JSON.stringify({ owner: "jagad", repo: "api" }),
        syncEnabled: false,
        logLevelThreshold: "error",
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
    expect((await db.errorSource.findMany()).map((source) => source.id)).toEqual(["source-existing"]);
    expect((await db.runbookAction.findMany()).map((action) => action.sourceId)).toEqual(["source-existing"]);
  });

  it("imports external sources without plugin-specific auth enforcement", async () => {
    const { store, db } = await createStore();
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
    const sources = await db.errorSource.findMany();
    expect(sources).toMatchObject([
      { sourceType: "github", name: "Jagad GitHub", accessTokenRef: null, refreshTokenRef: null },
    ]);
    expect((await db.runbookAction.findMany()).map((action) => action.sourceId)).toEqual([sources[0].id]);
  });

  it("stores imported external-source credentials outside the SQLite row", async () => {
    const credentialsStore = createCredentialsStore();
    const { store, db } = await createStore(credentialsStore);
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
          credentials: { authToken: "import-token", refreshToken: "import-refresh-token" },
        },
      ],
    };

    await store.importRunbooks({ artifact, options: { dryRun: false } });

    const sources = await db.errorSource.findMany();
    expect(sources).toMatchObject([{ accessTokenRef: null, refreshTokenRef: null }]);
    expect(JSON.stringify(sources)).not.toContain("import-token");
    expect(JSON.stringify(sources)).not.toContain("import-refresh-token");
    expect([...credentialsStore.saved]).toEqual([
      [sources[0].id, { accessToken: "import-token", refreshToken: "import-refresh-token" }],
    ]);
  });

  it("rejects external source actions that omit sourceRef", async () => {
    const { store } = await createStore();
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
    const db = await createDb();
    const credentialsStore = createCredentialsStore();
    const handlers = createRunbookHandlers(
      db,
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

    const sources = await db.errorSource.findMany();
    expect(sources).toMatchObject([{ accessTokenRef: null, refreshTokenRef: null }]);
    expect(JSON.stringify(sources)).not.toContain("imported-token");
    expect([...credentialsStore.saved]).toEqual([
      [sources[0].id, { accessToken: "imported-token", refreshToken: null }],
    ]);
  });

  it("starts GUI executions through the runbook gateway", async () => {
    const db = await createDb();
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
      db,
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
    const setup = async (storedRevision: number) => {
      const db = await createDb();
      await storeRunbook(db, runbookRow("rb-gui", { title: "Reviewed", revisionNumber: storedRevision }));
      const executionService = { start: vi.fn(async () => ({ executionId: "exec-1", resultId: "result-1" })), get: vi.fn(), cancel: vi.fn() };
      const handlers = createRunbookHandlers(
        db,
        { executionService: executionService as never, globalVariablesService: { list: vi.fn(async () => []) } as never },
        { edition: "ce" },
      );
      return { executionService, handlers };
    };

    it("starts the run when the stored revision is the one that was reviewed", async () => {
      const { executionService, handlers } = await setup(3);

      await expect(handlers["runbooks:execute"]({ runbookId: "rb-gui", expectedRevisionNumber: 3, incidentThreadId: "thread-1" })).resolves.toMatchObject({ executionId: "exec-1" });
      expect(executionService.start).toHaveBeenCalledTimes(1);
    });

    it("refuses, and starts nothing, when the runbook was edited after review", async () => {
      const { executionService, handlers } = await setup(4);

      await expect(handlers["runbooks:execute"]({ runbookId: "rb-gui", expectedRevisionNumber: 3 })).rejects.toThrow("changed after it was reviewed");
      expect(executionService.start).not.toHaveBeenCalled();
    });
  });

  it("rejects Pro-only LLM providers in CE imports", async () => {
    const db = await createDb();
    const executionService = {};
    const globalVariablesService = {
      list: vi.fn(async () => []),
    };
    const handlers = createRunbookHandlers(
      db,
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
    const db = await createDb();
    const executionService = {};
    const globalVariablesService = {
      list: vi.fn(async () => []),
    };
    const handlers = createRunbookHandlers(
      db,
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
    const db = await createDb();
    const executionService = {};
    const globalVariablesService = {
      list: vi.fn(async () => []),
    };
    const handlers = createRunbookHandlers(
      db,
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

it("rejects stage-less canonical diagnosis in both store write paths and leaves the stored rows unchanged", async () => {
  const { store, db } = await createStore();
  await storeRunbook(db, runbookRow("runbook"), [{ id: "kept", sortOrder: 0, type: "shell", title: "Kept", command: "true" }]);
  const before = [await db.runbook.findMany(), await db.runbookAction.findMany()];
  const action = { id: "action", type: "diagnosis", title: "Incomplete" };
  await expect(store.saveAction({ runbookId: "runbook", action })).rejects.toThrow("require a stage");
  await expect(store.updateActions({ runbookId: "runbook", actions: [action] })).rejects.toThrow("require a stage");
  expect([await db.runbook.findMany(), await db.runbookAction.findMany()]).toEqual(before);
});

it("keeps the coding agent of an AI step, so the step runs on the agent that was approved", async () => {
  const { store, db } = await createStore();
  await storeRunbook(db, runbookRow("runbook"));
  const agents = ["claude_code", "codex", "opencode", "antigravity"];

  await store.updateActions({
    runbookId: "runbook",
    actions: agents.map((llmProviderKey) => ({ id: llmProviderKey, type: "llm", title: llmProviderKey, prompt: "Summarize", llmProviderKey })),
  });

  const [saved] = await store.list();
  expect(saved.actions.map((action) => action.llmProviderKey)).toEqual(agents);
});
