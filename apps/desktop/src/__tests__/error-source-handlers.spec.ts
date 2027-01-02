import { jsonObjectSchema, type JsonInputObject, type JsonObject } from "@bitsentry-ce/core/shared/json";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { DbRow } from "@bitsentry-ce/core/features/desktop/desktop-database-client";
import { createDesktopErrorSourcesHandlers, type DesktopErrorSourcesDatabase } from "@bitsentry-ce/core/features/error-sources/desktop-error-sources.handlers";
import {
  createDesktopOauthManagerBindings,
  type OAuthProviderConfig,
} from "@bitsentry-ce/core/features/error-sources/desktop-oauth-manager";
import type {
  ErrorSourceCredentials,
  ErrorSourceCredentialsStore,
} from "@bitsentry-ce/core/features/error-sources/resolve-error-source-credentials";
import {
  DesktopConnectorRuntimeService,
  type DesktopConnectorDataSourceRecord,
  type DesktopConnectorDescriptor,
  type DesktopConnectorExecutionRequest,
  type DesktopConnectorExecutionResult,
  type DesktopConnectorPersistedDataSourceSetup,
} from "@bitsentry-ce/core/features/connectors";
import { createProviderAction } from "./helpers/errorSourceFixtures";

class TestConnectorRuntimeService extends DesktopConnectorRuntimeService {
  readonly executeActionMock =
    vi.fn<
      (
        input: DesktopConnectorExecutionRequest,
      ) => Promise<DesktopConnectorExecutionResult>
    >();

  constructor(private readonly descriptors: DesktopConnectorDescriptor[]) {
    super();
  }

  override listConnectors(): DesktopConnectorDescriptor[] {
    return this.descriptors;
  }

  override getConnector(connectorId: string): DesktopConnectorDescriptor | null {
    return this.descriptors.find((connector) => connector.id === connectorId) ?? null;
  }

  override resolveErrorSourceSetup(input: {
    connectorId: string;
    setupValues: JsonInputObject;
  }): Promise<DesktopConnectorPersistedDataSourceSetup> {
    if (input.connectorId !== "posthog") {
      return super.resolveErrorSourceSetup(input);
    }

    return Promise.resolve(buildPostHogPersistedSetup(input.setupValues));
  }

  override buildErrorSourceAuth(input: {
    connectorId: string;
    source: DesktopConnectorDataSourceRecord;
  }): Promise<JsonInputObject> {
    if (input.connectorId !== "posthog") {
      return super.buildErrorSourceAuth(input);
    }

    return Promise.resolve(
      buildPostHogAuth(input.source.accessTokenRef, input.source.configuration),
    );
  }

  override buildErrorSourceProbeAuth(input: {
    connectorId: string;
    persistedSetup: DesktopConnectorPersistedDataSourceSetup;
  }): Promise<JsonInputObject> {
    if (input.connectorId !== "posthog") {
      return super.buildErrorSourceProbeAuth(input);
    }

    return Promise.resolve(
      buildPostHogAuth(
        input.persistedSetup.accessTokenRef,
        input.persistedSetup.configuration,
      ),
    );
  }

  override executeAction(
    input: DesktopConnectorExecutionRequest,
  ): Promise<DesktopConnectorExecutionResult> {
    return this.executeActionMock(input);
  }
}

function readString(value: unknown): string {
  if (typeof value !== "string") {
    return "";
  }

  return value.trim();
}

function readStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }

  return value
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function buildPostHogPersistedSetup(
  setupValues: JsonInputObject,
): DesktopConnectorPersistedDataSourceSetup {
  const configuration: JsonObject = {};
  const baseUrl = readString(setupValues.baseUrl);
  const orgSlug = readString(setupValues.orgSlug);
  const projectIds = readStringArray(setupValues.projectIds);
  if (baseUrl.length > 0) {
    configuration.baseUrl = baseUrl;
  }
  if (orgSlug.length > 0) {
    configuration.orgSlug = orgSlug;
  }
  if (projectIds.length > 0) {
    configuration.projectIds = projectIds;
  }

  const accessToken = readString(setupValues.authToken);
  const refreshToken = readString(setupValues.refreshToken);
  let accessTokenRef: string | undefined;
  let refreshTokenRef: string | undefined;
  if (accessToken.length > 0) {
    accessTokenRef = accessToken;
  }
  if (refreshToken.length > 0) {
    refreshTokenRef = refreshToken;
  }
  return {
    accessTokenRef,
    refreshTokenRef,
    configuration,
  };
}

function buildPostHogAuth(
  accessTokenRef: string | null | undefined,
  configuration: unknown,
) {
  const auth = { ...jsonObjectSchema.optional().parse(configuration) };
  const accessToken = readString(accessTokenRef);
  if (accessToken.length > 0) {
    auth.accessToken = accessToken;
  }

  return auth;
}

const posthogOauthConfig: OAuthProviderConfig = {
  envClientIdName: "POSTHOG_OAUTH_CLIENT_ID",
  envClientSecretName: "POSTHOG_OAUTH_CLIENT_SECRET",
  envRedirectUriName: "POSTHOG_OAUTH_REDIRECT_URI",
  defaultRedirectUri: "bitsentry-desktop-ce://oauth/callback",
  scopes: ["organization:read", "project:read", "query:read"],
  publicClient: true,
};

function createPostHogConnectorDescriptor(): DesktopConnectorDescriptor {
  return {
    id: "posthog",
    name: "PostHog",
    version: "1.0.0",
    description: "PostHog code connector.",
    type: "data_source",
    metadata: {
      dataSource: {
        sourceType: "posthog",
        oauth: posthogOauthConfig,
        setupFields: [
          {
            key: "accessToken",
            label: "API key",
            required: true,
            control: "password",
          },
          {
            key: "baseUrl",
            label: "PostHog base URL",
            required: false,
            control: "text",
          },
          {
            key: "orgSlug",
            label: "Organization ID",
            required: false,
            control: "text",
          },
          {
            key: "projectIds",
            label: "Project IDs",
            required: false,
            control: "multiline_list",
          },
        ],
      },
    },
    auth: {
      fields: [
        {
          key: "accessToken",
          label: "API key",
          type: "string",
          required: true,
        },
      ],
    },
    actions: [
      createProviderAction("exchange_code_for_token"),
      createProviderAction("list_organizations"),
      createProviderAction("list_projects"),
      createProviderAction("query_issues"),
    ],
  };
}

function createTestDb() {
  const now = new Date().toISOString();
  const existingSource = {
    id: "source-1",
    sourceType: "posthog",
    name: "Production PostHog",
    accessTokenRef: "phx-token",
    refreshTokenRef: null,
    expiresAt: null,
    grantedScopes: JSON.stringify([]),
    configuration: JSON.stringify({
      orgSlug: "org-1",
      projectIds: ["177710"],
    }),
    logLevelThreshold: "error",
    additionalMetadata: JSON.stringify({
      connectorId: "posthog",
    }),
    syncEnabled: true,
    autoDiagnosisEnabled: false,
    lastSyncAt: null,
    lastSyncStatus: null,
    lastSyncError: null,
    createdAt: now,
    updatedAt: now,
  };
  const rows = new Map<string, DbRow>([[existingSource.id, existingSource]]);

  const db = {
    errorSource: {
      create: ({ data }: { data: DbRow }) => {
        const row = {
          ...data,
          lastSyncAt: null,
          lastSyncStatus: null,
          lastSyncError: null,
          createdAt: now,
          updatedAt: now,
        };
        rows.set(String(data.id), row);
        return Promise.resolve(row);
      },
      delete: vi.fn(),
      deleteMany: vi.fn(),
      findMany: vi.fn(),
      findFirst: vi.fn(),
      count: vi.fn(),
      upsert: vi.fn(),
      findUnique: ({ where }: { where: { id: string } }) =>
        Promise.resolve(rows.get(where.id) ?? null),
      update: ({ where, data }: { where: { id: string }; data: DbRow }) => {
        const row = { ...rows.get(where.id), ...data, updatedAt: now };
        rows.set(where.id, row);
        return Promise.resolve(row);
      },
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    setting: {
      findMany: vi.fn().mockResolvedValue([]),
      findUnique: vi.fn().mockResolvedValue({
        key: "errorSources.oauth.state-1",
        value: JSON.stringify({
          sourceType: "posthog",
          connectorId: "posthog",
          codeVerifier: "verifier-1",
          createdAt: now,
        }),
      }),
      upsert: vi.fn().mockResolvedValue({}),
      delete: vi.fn().mockResolvedValue({}),
    },
    errorIssue: {
      upsert: vi.fn(), findUnique: vi.fn(), findMany: vi.fn(), update: vi.fn(), count: vi.fn(),
    },
    errorEvent: {
      upsert: vi.fn(), findUnique: vi.fn(), findMany: vi.fn(), update: vi.fn(), count: vi.fn(),
    },
  };
  return { db, rows };
}

function rowNamed(rows: Map<string, DbRow>, name: string): DbRow | undefined {
  return [...rows.values()].find((row) => row.name === name);
}

function createCredentialsStore(
  saved: Record<string, ErrorSourceCredentials> = {},
) {
  const credentials = new Map(Object.entries(saved));
  const store: ErrorSourceCredentialsStore = {
    get: async (sourceId) =>
      credentials.get(sourceId) ?? { accessToken: null, refreshToken: null },
    set: async (sourceId, next) => {
      credentials.set(sourceId, next);
    },
    clear: async (sourceId) => {
      credentials.delete(sourceId);
    },
  };
  return { credentials, store };
}

function createDb(): DesktopErrorSourcesDatabase {
  return createTestDb().db;
}

describe("desktop error source handlers", () => {
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it("tests sources through matching code connector actions", async () => {
    vi.useFakeTimers();
    const runtime = new TestConnectorRuntimeService([
      createPostHogConnectorDescriptor(),
    ]);
    runtime.executeActionMock.mockImplementation((input) => {
      if (input.auth?.accessToken !== "phx-token") {
        return Promise.reject(new Error("Invalid PostHog token."));
      }

      return Promise.resolve({
        connectorId: "posthog",
        actionId: "query_issues",
        ok: true,
        status: 200,
        summary: "Queried PostHog issues.",
        data: {
          issues: [{ id: "issue-1" }],
          hasMore: false,
        },
      });
    });
    const oauthBindings = createDesktopOauthManagerBindings();
    const handlers = createDesktopErrorSourcesHandlers(createDb(), {
      OauthManagerService: oauthBindings.OauthManagerService,
      connectorRuntime: runtime,
    });

    await expect(
      handlers["errorSources:testConnection"]?.({ id: "source-1" }),
    ).resolves.toEqual({
      success: true,
      provider: "posthog",
      organizationCount: 1,
      projectCount: 1,
    });
  });

  it("rejects failed organization-only connector connection tests", async () => {
    const runtime = new TestConnectorRuntimeService([
      {
        ...createPostHogConnectorDescriptor(),
        actions: [createProviderAction("list_organizations")],
      },
    ]);
    runtime.executeActionMock.mockResolvedValue({
      connectorId: "posthog",
      actionId: "list_organizations",
      ok: false,
      status: 401,
      summary: "PostHog organizations unavailable.",
      data: [],
    });
    const oauthBindings = createDesktopOauthManagerBindings();
    const handlers = createDesktopErrorSourcesHandlers(createDb(), {
      OauthManagerService: oauthBindings.OauthManagerService,
      connectorRuntime: runtime,
    });

    await expect(
      handlers["errorSources:testConnection"]?.({ id: "source-1" }),
    ).rejects.toThrow("PostHog organizations unavailable.");
  });

  it("probes connections through matching code connector actions", async () => {
    const runtime = new TestConnectorRuntimeService([
      createPostHogConnectorDescriptor(),
    ]);
    runtime.executeActionMock.mockImplementation((input) => {
      if (
        input.auth?.accessToken !== "phx-token" ||
        input.auth.baseUrl !== "https://self-hosted.posthog.internal"
      ) {
        return Promise.reject(new Error("Unexpected PostHog credentials."));
      }
      if (input.actionId === "list_organizations") {
        return Promise.resolve({
          connectorId: input.connectorId,
          actionId: input.actionId,
          ok: true,
          status: 200,
          summary: "Listed organizations.",
          data: [
            { slug: "org-1", name: "Production" },
            { slug: "org-2", name: "Staging" },
          ],
        });
      }

      return Promise.resolve({
        connectorId: input.connectorId,
        actionId: input.actionId,
        ok: true,
        status: 200,
        summary: "Listed projects.",
        data: [
          {
            id: "177710",
            slug: "product-analytics",
            name: "Product Analytics",
          },
        ],
      });
    });
    const oauthBindings = createDesktopOauthManagerBindings();
    const handlers = createDesktopErrorSourcesHandlers(createDb(), {
      OauthManagerService: oauthBindings.OauthManagerService,
      connectorRuntime: runtime,
    });

    await expect(
      handlers["errorSources:probeConnection"]?.({
        connectorId: "posthog",
        sourceType: "posthog",
        setupValues: {
          authToken: "phx-token",
          orgSlug: "org-1",
          baseUrl: "https://self-hosted.posthog.internal",
        },
      }),
    ).resolves.toEqual({
      organizations: [{ id: "org-1", name: "Production" }],
      projects: [
        {
          id: "177710",
          name: "Product Analytics",
          orgId: "org-1",
        },
      ],
    });
  });

  it("rejects failed connector organization probe results", async () => {
    const runtime = new TestConnectorRuntimeService([
      createPostHogConnectorDescriptor(),
    ]);
    runtime.executeActionMock.mockResolvedValue({
      connectorId: "posthog",
      actionId: "list_organizations",
      ok: false,
      status: 401,
      summary: "Invalid PostHog token.",
      data: [],
    });
    const oauthBindings = createDesktopOauthManagerBindings();
    const handlers = createDesktopErrorSourcesHandlers(createDb(), {
      OauthManagerService: oauthBindings.OauthManagerService,
      connectorRuntime: runtime,
    });

    await expect(
      handlers["errorSources:probeConnection"]?.({
        connectorId: "posthog",
        sourceType: "posthog",
        setupValues: {
          authToken: "phx-token",
        },
      }),
    ).rejects.toThrow("Invalid PostHog token.");
  });

  it("rejects failed connector project probe results", async () => {
    const runtime = new TestConnectorRuntimeService([
      createPostHogConnectorDescriptor(),
    ]);
    runtime.executeActionMock.mockImplementation((input) => {
      if (input.actionId === "list_organizations") {
        return Promise.resolve({
          connectorId: input.connectorId,
          actionId: input.actionId,
          ok: true,
          status: 200,
          summary: "Listed organizations.",
          data: [{ slug: "org-1", name: "Production" }],
        });
      }

      return Promise.resolve({
        connectorId: input.connectorId,
        actionId: input.actionId,
        ok: false,
        status: 500,
        summary: "PostHog projects unavailable.",
        data: [],
      });
    });
    const oauthBindings = createDesktopOauthManagerBindings();
    const handlers = createDesktopErrorSourcesHandlers(createDb(), {
      OauthManagerService: oauthBindings.OauthManagerService,
      connectorRuntime: runtime,
    });

    await expect(
      handlers["errorSources:probeConnection"]?.({
        connectorId: "posthog",
        sourceType: "posthog",
        setupValues: {
          authToken: "phx-token",
        },
      }),
    ).rejects.toThrow("PostHog projects unavailable.");
  });

  it("creates sources through matching code connector metadata", async () => {
    vi.useFakeTimers();
    const runtime = new TestConnectorRuntimeService([
      createPostHogConnectorDescriptor(),
    ]);
    const { db, rows } = createTestDb();
    rows.clear();
    const oauthBindings = createDesktopOauthManagerBindings();
    const handlers = createDesktopErrorSourcesHandlers(db, {
      OauthManagerService: oauthBindings.OauthManagerService,
      connectorRuntime: runtime,
    });

    await expect(
      handlers["errorSources:create"]?.({
        connectorId: "posthog",
        sourceType: "posthog",
        name: "Production PostHog",
        setupValues: {
          authToken: "phx-token",
          orgSlug: "org-1",
          projectIds: ["177710"],
          baseUrl: "https://eu.posthog.com",
        },
        syncEnabled: false,
        autoDiagnosisEnabled: true,
      }),
    ).resolves.toMatchObject({
      connectorId: "posthog",
      sourceType: "posthog",
      name: "Production PostHog",
      syncEnabled: false,
      autoDiagnosisEnabled: true,
      configuration: {
        baseUrl: "https://eu.posthog.com",
        orgSlug: "org-1",
        projectIds: ["177710"],
      },
    });

    const row = rowNamed(rows, "Production PostHog");
    expect(row).toMatchObject({
      sourceType: "posthog",
      accessTokenRef: "phx-token",
      syncEnabled: false,
      autoDiagnosisEnabled: true,
    });
    expect(JSON.parse(String(row?.configuration))).toEqual({
      baseUrl: "https://eu.posthog.com",
      orgSlug: "org-1",
      projectIds: ["177710"],
    });
  });

  it("stores created source tokens outside the SQLite row", async () => {
    const runtime = new TestConnectorRuntimeService([
      createPostHogConnectorDescriptor(),
    ]);
    const { db, rows } = createTestDb();
    const { credentials, store } = createCredentialsStore();
    const oauthBindings = createDesktopOauthManagerBindings();
    const handlers = createDesktopErrorSourcesHandlers(db, {
      OauthManagerService: oauthBindings.OauthManagerService,
      connectorRuntime: runtime,
      credentialsStore: store,
    });

    await handlers["errorSources:create"]?.({
      connectorId: "posthog",
      sourceType: "posthog",
      name: "Protected PostHog",
      setupValues: { authToken: "phx-token", baseUrl: undefined },
    });

    const row = rowNamed(rows, "Protected PostHog");
    expect(row).toMatchObject({ accessTokenRef: null, refreshTokenRef: null });
    expect([...credentials]).toEqual([
      [row?.id, { accessToken: "phx-token", refreshToken: null }],
    ]);
  });

  it("updates sources through matching code connector metadata", async () => {
    vi.useFakeTimers();
    const runtime = new TestConnectorRuntimeService([
      createPostHogConnectorDescriptor(),
    ]);
    const { db, rows } = createTestDb();
    const oauthBindings = createDesktopOauthManagerBindings();
    const handlers = createDesktopErrorSourcesHandlers(db, {
      OauthManagerService: oauthBindings.OauthManagerService,
      connectorRuntime: runtime,
    });

    await expect(
      handlers["errorSources:update"]?.({
        id: "source-1",
        setupValues: {
          projectIds: ["999"],
          baseUrl: "https://self-hosted.posthog.internal",
        },
      }),
    ).resolves.toMatchObject({
      connectorId: "posthog",
      sourceType: "posthog",
      configuration: {
        baseUrl: "https://self-hosted.posthog.internal",
        orgSlug: "org-1",
        projectIds: ["999"],
      },
    });

    expect(rows.get("source-1")).toMatchObject({
      name: "Production PostHog",
      accessTokenRef: "phx-token",
    });
  });

  it("clears stale OAuth refresh fields when setup replaces the access token", async () => {
    const runtime = new TestConnectorRuntimeService([
      createPostHogConnectorDescriptor(),
    ]);
    const { db, rows } = createTestDb();
    rows.set("source-1", {
      ...rows.get("source-1"),
      refreshTokenRef: "stale-refresh-token",
      expiresAt: "2026-06-01T00:00:00.000Z",
      grantedScopes: JSON.stringify(["project:read"]),
    });
    const oauthBindings = createDesktopOauthManagerBindings();
    const handlers = createDesktopErrorSourcesHandlers(db, {
      OauthManagerService: oauthBindings.OauthManagerService,
      connectorRuntime: runtime,
    });

    await expect(
      handlers["errorSources:update"]?.({
        id: "source-1",
        setupValues: {
          authToken: "manual-replacement-token",
        },
      }),
    ).resolves.toMatchObject({
      sourceType: "posthog",
    });

    expect(rows.get("source-1")).toMatchObject({
      accessTokenRef: "manual-replacement-token",
      refreshTokenRef: null,
      expiresAt: null,
      grantedScopes: "[]",
    });
  });

  it("stores refresh-only setup in encrypted storage without persisting the token in SQLite", async () => {
    const runtime = new TestConnectorRuntimeService([
      createPostHogConnectorDescriptor(),
    ]);
    const { db, rows } = createTestDb();
    const { credentials, store } = createCredentialsStore({
      "source-1": {
        accessToken: "existing-access-token",
        refreshToken: "existing-refresh-token",
      },
    });
    const oauthBindings = createDesktopOauthManagerBindings();
    const handlers = createDesktopErrorSourcesHandlers(db, {
      OauthManagerService: oauthBindings.OauthManagerService,
      connectorRuntime: runtime,
      credentialsStore: store,
    });

    await expect(
      handlers["errorSources:update"]?.({
        id: "source-1",
        setupValues: {
          refreshToken: "new-refresh-token",
        },
      }),
    ).resolves.toMatchObject({
      sourceType: "posthog",
    });

    expect(credentials.get("source-1")).toEqual({
      accessToken: "existing-access-token",
      refreshToken: "new-refresh-token",
    });
    expect(rows.get("source-1")).toMatchObject({ accessTokenRef: null, refreshTokenRef: null });
    expect(JSON.stringify(rows.get("source-1"))).not.toContain("new-refresh-token");
  });

  it("clears stale connector setup configuration fields on update", async () => {
    const runtime = new TestConnectorRuntimeService([
      createPostHogConnectorDescriptor(),
    ]);
    const { db, rows } = createTestDb();
    const oauthBindings = createDesktopOauthManagerBindings();
    const handlers = createDesktopErrorSourcesHandlers(db, {
      OauthManagerService: oauthBindings.OauthManagerService,
      connectorRuntime: runtime,
    });

    await expect(
      handlers["errorSources:update"]?.({
        id: "source-1",
        setupValues: {
          projectIds: [],
        },
      }),
    ).resolves.toMatchObject({
      configuration: {
        orgSlug: "org-1",
      },
    });

    expect(JSON.parse(String(rows.get("source-1")?.configuration))).toEqual({
      orgSlug: "org-1",
    });
  });

  it("completes OAuth for sources through matching code connector metadata", async () => {
    vi.useFakeTimers();
    const runtime = new TestConnectorRuntimeService([
      createPostHogConnectorDescriptor(),
    ]);
    runtime.executeActionMock.mockImplementation((request) => {
      if (
        request.input?.code !== "code-1" ||
        request.input.clientId !== "client-id"
      ) {
        return Promise.reject(new Error("Invalid OAuth code."));
      }

      return Promise.resolve({
        connectorId: "posthog",
        actionId: "exchange_code_for_token",
        ok: true,
        status: 200,
        summary: "Exchanged OAuth code.",
        data: {
          accessToken: "phx-oauth-token",
          refreshToken: "phr-oauth-refresh-token",
          scope: "error_tracking:read project:read",
        },
      });
    });
    const { db, rows } = createTestDb();
    const oauthBindings = createDesktopOauthManagerBindings();
    const handlers = createDesktopErrorSourcesHandlers(db, {
      OauthManagerService: oauthBindings.OauthManagerService,
      connectorRuntime: runtime,
    });

    await expect(
      handlers["errorSources:completeOAuth"]?.({
        connectorId: "posthog",
        sourceType: "posthog",
        code: "code-1",
        state: "state-1",
        clientId: "client-id",
        name: "OAuth PostHog",
        setupValues: {
          projectIds: ["999"],
          baseUrl: "https://eu.posthog.com",
        },
      }),
    ).resolves.toMatchObject({
      source: {
        connectorId: "posthog",
        sourceType: "posthog",
        name: "OAuth PostHog",
        configuration: {
          baseUrl: "https://eu.posthog.com",
          projectIds: ["999"],
        },
      },
      organizations: [],
      projects: [],
    });

    const row = rowNamed(rows, "OAuth PostHog");
    expect(row).toMatchObject({
      sourceType: "posthog",
      accessTokenRef: "phx-oauth-token",
      refreshTokenRef: "phr-oauth-refresh-token",
      grantedScopes: JSON.stringify(["error_tracking:read", "project:read"]),
    });
    expect(JSON.parse(String(row?.configuration))).toEqual({
      baseUrl: "https://eu.posthog.com",
      oauthClientId: "client-id",
      projectIds: ["999"],
    });
  });

  it("keeps the OAuth client secret out of SQLite", async () => {
    vi.useFakeTimers();
    const runtime = new TestConnectorRuntimeService([
      createPostHogConnectorDescriptor(),
    ]);
    runtime.executeActionMock.mockResolvedValue({
      connectorId: "posthog",
      actionId: "exchange_code_for_token",
      ok: true,
      status: 200,
      summary: "Exchanged OAuth code.",
      data: { accessToken: "phx-oauth-token", refreshToken: "phr-oauth-refresh-token" },
    });
    const { db, rows } = createTestDb();
    const { credentials, store } = createCredentialsStore();
    const handlers = createDesktopErrorSourcesHandlers(db, {
      OauthManagerService: createDesktopOauthManagerBindings().OauthManagerService,
      connectorRuntime: runtime,
      credentialsStore: store,
    });

    await handlers["errorSources:completeOAuth"]?.({
      connectorId: "posthog",
      sourceType: "posthog",
      code: "code-1",
      state: "state-1",
      clientId: "client-id",
      clientSecret: "own-app-secret",
      name: "OAuth PostHog",
      setupValues: { projectIds: ["999"] },
    });

    const row = rowNamed(rows, "OAuth PostHog");
    expect(JSON.parse(String(row?.configuration))).toEqual({ oauthClientId: "client-id", projectIds: ["999"] });
    expect(credentials.get(String(row?.id))).toEqual({
      accessToken: "phx-oauth-token",
      refreshToken: "phr-oauth-refresh-token",
      clientSecret: "own-app-secret",
    });

    await handlers["errorSources:update"]?.({ id: String(row?.id), configuration: { oauthClientSecret: "rotated-secret" } });

    expect(JSON.stringify(rows.get(String(row?.id)))).not.toContain("rotated-secret");
    expect(credentials.get(String(row?.id))).toEqual({
      accessToken: "phx-oauth-token",
      refreshToken: "phr-oauth-refresh-token",
      clientSecret: "rotated-secret",
    });

    vi.spyOn(db.errorSource, "update").mockRejectedValueOnce(new Error("database is locked"));
    await expect(handlers["errorSources:update"]?.({
      id: String(row?.id),
      configuration: { oauthClientId: "other-client", oauthClientSecret: "other-secret" },
    })).rejects.toThrow("database is locked");
    expect(credentials.get(String(row?.id))?.clientSecret).toBe("rotated-secret");
  });

  it("persists custom connector-owned configuration fields declared in setup metadata", async () => {
    vi.useFakeTimers();
    const runtime = new TestConnectorRuntimeService([
      {
        id: "vendor-wazuh",
        name: "Vendor Wazuh",
        version: "1.0.0",
        description: "Custom Wazuh-flavored connector",
        type: "data_source",
        metadata: {
          dataSource: {
            sourceType: "wazuh",
            setupFields: [
              { key: "authToken", label: "Auth Token", required: false, control: "password" },
              { key: "tenantCode", label: "Tenant Code", required: true, control: "text" },
            ],
          },
        },
        auth: { fields: [] },
        actions: [],
      },
    ]);
    const oauthBindings = createDesktopOauthManagerBindings();
    const handlers = createDesktopErrorSourcesHandlers(createDb(), {
      OauthManagerService: oauthBindings.OauthManagerService,
      connectorRuntime: runtime,
    });

    await expect(
      handlers["errorSources:create"]?.({
        connectorId: "vendor-wazuh",
        sourceType: "wazuh",
        name: "Tenant Wazuh",
        setupValues: { authToken: "wazuh-token", tenantCode: "blue-team" },
      }),
    ).resolves.toMatchObject({
      connectorId: "vendor-wazuh",
      sourceType: "wazuh",
      name: "Tenant Wazuh",
      configuration: { tenantCode: "blue-team" },
    });
  });

  it("tests alert-search sources without requiring a saved source token", async () => {
    vi.useFakeTimers();
    const runtime = new TestConnectorRuntimeService([
      {
        id: "wazuh",
        name: "Wazuh",
        version: "1.0.0",
        description: "Wazuh connector",
        type: "data_source",
        metadata: { dataSource: { sourceType: "wazuh", setupFields: [] } },
        auth: { fields: [] },
        actions: [createProviderAction("search_alerts")],
      },
    ]);
    runtime.executeActionMock.mockResolvedValue({
      connectorId: "wazuh",
      actionId: "search_alerts",
      ok: true,
      status: 200,
      summary: "Fetched 0 Wazuh alert(s).",
      data: { issueCount: 0 },
    });
    const { db, rows } = createTestDb();
    rows.set("source-wazuh", {
      id: "source-wazuh",
      sourceType: "wazuh",
      name: "Production Wazuh",
      accessTokenRef: null,
      refreshTokenRef: null,
      expiresAt: null,
      grantedScopes: "[]",
      configuration: JSON.stringify({ baseUrl: "https://wazuh.example.com:9200/", indexPatterns: ["wazuh-alerts-*"] }),
      logLevelThreshold: "error",
      additionalMetadata: JSON.stringify({ connectorId: "wazuh" }),
      syncEnabled: true,
      autoDiagnosisEnabled: false,
      lastSyncAt: null,
      lastSyncStatus: null,
      lastSyncError: null,
      createdAt: "2026-06-28T00:00:00.000Z",
      updatedAt: "2026-06-28T00:00:00.000Z",
    });
    const oauthBindings = createDesktopOauthManagerBindings();
    const handlers = createDesktopErrorSourcesHandlers(db, {
      OauthManagerService: oauthBindings.OauthManagerService,
      connectorRuntime: runtime,
    });

    await expect(handlers["errorSources:testConnection"]?.({ id: "source-wazuh" })).resolves.toEqual({
      success: true,
      provider: "wazuh",
      organizationCount: 0,
      projectCount: 0,
    });
  });

  it("returns a clean disconnected result when connector auth is still incomplete", async () => {
    const runtime = new TestConnectorRuntimeService([createPostHogConnectorDescriptor()]);
    runtime.executeActionMock.mockRejectedValue(new Error("accessToken is required"));
    const oauthBindings = createDesktopOauthManagerBindings();
    const handlers = createDesktopErrorSourcesHandlers(createDb(), {
      OauthManagerService: oauthBindings.OauthManagerService,
      connectorRuntime: runtime,
    });

    await expect(handlers["errorSources:testConnection"]?.({ id: "source-1" })).resolves.toEqual({
      success: false,
      provider: "posthog",
      organizationCount: 0,
      projectCount: 0,
    });
  });

  it.each([
    { handler: "errorSources:testConnection", connector: "posthog", input: { id: "source-1" } },
    {
      handler: "errorSources:probeConnection",
      connector: "posthog",
      input: { connectorId: "posthog", sourceType: "posthog", setupValues: { accessToken: "phx-token" } },
    },
    {
      handler: "errorSources:create",
      connector: "github",
      input: {
        connectorId: "github",
        sourceType: "github",
        name: "GitHub Issues",
        setupValues: { accessToken: "gh-token" },
        configuration: { defaultQuery: "is:issue is:open" },
      },
    },
    { handler: "errorSources:update", connector: "posthog", input: { id: "source-1", setupValues: { projectIds: ["999"] } } },
    {
      handler: "errorSources:completeOAuth",
      connector: "posthog",
      input: { connectorId: "posthog", sourceType: "posthog", code: "code-1", state: "state-1" },
    },
  ] as const)("rejects $handler without a matching code connector", async ({ handler, connector, input }) => {
    const runtime = new TestConnectorRuntimeService([]);
    const { db, rows } = createTestDb();
    const before = [...rows];
    const oauthBindings = createDesktopOauthManagerBindings();
    const handlers = createDesktopErrorSourcesHandlers(db, {
      OauthManagerService: oauthBindings.OauthManagerService,
      connectorRuntime: runtime,
    });

    await expect(handlers[handler]?.(input as never)).rejects.toThrow(
      `Error source connector "${connector}" does not match source type ${connector}`,
    );
    expect([...rows]).toEqual(before);
  });
});
