import { jsonObjectSchema, type JsonInputObject, type JsonObject } from "@bitsentry-ce/core/shared/json";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { DbRow } from "@bitsentry-ce/core/features/desktop/desktop-database-client";
import { createDesktopErrorSourcesHandlers, type DesktopErrorSourcesDatabase } from "@bitsentry-ce/core/features/error-sources/desktop-error-sources.handlers";
import {
  createDesktopOauthManagerBindings,
  type OAuthProviderConfig,
} from "@bitsentry-ce/core/features/error-sources/desktop-oauth-manager";
import {
  DesktopPluginRuntimeService,
  type DesktopPluginDataSourceRecord,
  type DesktopPluginDescriptor,
  type DesktopPluginExecutionRequest,
  type DesktopPluginExecutionResult,
  type DesktopPluginPersistedDataSourceSetup,
} from "@bitsentry-ce/core/features/plugins";

class TestPluginRuntimeService extends DesktopPluginRuntimeService {
  readonly executeActionMock =
    vi.fn<
      (
        input: DesktopPluginExecutionRequest,
      ) => Promise<DesktopPluginExecutionResult>
    >();

  constructor(private readonly descriptors: DesktopPluginDescriptor[]) {
    super();
  }

  override listPlugins(): DesktopPluginDescriptor[] {
    return this.descriptors;
  }

  override getPlugin(pluginId: string): DesktopPluginDescriptor | null {
    return this.descriptors.find((plugin) => plugin.id === pluginId) ?? null;
  }

  override resolveErrorSourceSetup(input: {
    pluginId: string;
    setupValues: JsonInputObject;
  }): Promise<DesktopPluginPersistedDataSourceSetup> {
    if (input.pluginId !== "posthog") {
      return super.resolveErrorSourceSetup(input);
    }

    return Promise.resolve(buildPostHogPersistedSetup(input.setupValues));
  }

  override buildErrorSourceAuth(input: {
    pluginId: string;
    source: DesktopPluginDataSourceRecord;
  }): Promise<JsonInputObject> {
    if (input.pluginId !== "posthog") {
      return super.buildErrorSourceAuth(input);
    }

    return Promise.resolve(
      buildPostHogAuth(input.source.accessTokenRef, input.source.configuration),
    );
  }

  override buildErrorSourceProbeAuth(input: {
    pluginId: string;
    persistedSetup: DesktopPluginPersistedDataSourceSetup;
  }): Promise<JsonInputObject> {
    if (input.pluginId !== "posthog") {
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
    input: DesktopPluginExecutionRequest,
  ): Promise<DesktopPluginExecutionResult> {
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
): DesktopPluginPersistedDataSourceSetup {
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

function createProviderAction(
  id: string,
): DesktopPluginDescriptor["actions"][number] {
  return {
    id,
    title: id,
    description: `${id} action.`,
    riskLevel: "read",
    fields: [],
  };
}

const posthogOauthConfig: OAuthProviderConfig = {
  envClientIdName: "POSTHOG_OAUTH_CLIENT_ID",
  envClientSecretName: "POSTHOG_OAUTH_CLIENT_SECRET",
  envRedirectUriName: "POSTHOG_OAUTH_REDIRECT_URI",
  defaultRedirectUri: "bitsentry-desktop-ce://oauth/callback",
  scopes: ["organization:read", "project:read", "query:read"],
  publicClient: true,
};

function createPostHogPluginDescriptor(): DesktopPluginDescriptor {
  return {
    id: "posthog",
    name: "PostHog",
    version: "1.0.0",
    description: "PostHog code plugin.",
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
      pluginId: "posthog",
    }),
    syncEnabled: true,
    autoDiagnosisEnabled: false,
    lastSyncAt: null,
    lastSyncStatus: null,
    lastSyncError: null,
    createdAt: now,
    updatedAt: now,
  };
  const create = vi.fn(({ data }: { data: DbRow }) =>
    Promise.resolve({
      ...data,
      lastSyncAt: null,
      lastSyncStatus: null,
      lastSyncError: null,
      createdAt: now,
      updatedAt: now,
    }),
  );
  const update = vi.fn(
    ({ data }: { where: { id: string }; data: DbRow }) =>
      Promise.resolve({
        ...existingSource,
        ...data,
        updatedAt: now,
      }),
  );

  const db = {
    errorSource: {
      create,
      delete: vi.fn(),
      deleteMany: vi.fn(),
      groupBy: vi.fn(),
      findMany: vi.fn(),
      findFirst: vi.fn(),
      count: vi.fn(),
      upsert: vi.fn(),
      findUnique: vi.fn().mockResolvedValue(existingSource),
      update,
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    setting: {
      findMany: vi.fn().mockResolvedValue([]),
      findUnique: vi.fn().mockResolvedValue({
        key: "errorSources.oauth.state-1",
        value: JSON.stringify({
          sourceType: "posthog",
          pluginId: "posthog",
          codeVerifier: "verifier-1",
          createdAt: now,
        }),
      }),
      upsert: vi.fn().mockResolvedValue({}),
      delete: vi.fn().mockResolvedValue({}),
    },
    errorIssue: {
      create: vi.fn(), findUnique: vi.fn(), findMany: vi.fn(), update: vi.fn(), count: vi.fn(),
    },
    errorEvent: {
      create: vi.fn(), findUnique: vi.fn(), findMany: vi.fn(), update: vi.fn(), count: vi.fn(),
    },
    telemetryDaily: { upsert: vi.fn() },
    telemetryEntry: { findUnique: vi.fn(), create: vi.fn() },
    diagnosisEntry: { upsert: vi.fn() },
    diagnosisEntrySourceRef: { upsert: vi.fn() },
    $queryRawUnsafe: vi.fn(),
  };
  return { db, create, update };
}

function createDb(): DesktopErrorSourcesDatabase {
  return createTestDb().db;
}

describe("desktop error source handlers", () => {
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it("tests sources through matching code plugin actions", async () => {
    vi.useFakeTimers();
    const runtime = new TestPluginRuntimeService([
      createPostHogPluginDescriptor(),
    ]);
    runtime.executeActionMock.mockResolvedValue({
      pluginId: "posthog",
      actionId: "query_issues",
      ok: true,
      status: 200,
      summary: "Queried PostHog issues.",
      data: {
        issues: [{ id: "issue-1" }],
        hasMore: false,
      },
    });
    const oauthBindings = createDesktopOauthManagerBindings();
    const handlers = createDesktopErrorSourcesHandlers(createDb(), {
      OauthManagerService: oauthBindings.OauthManagerService,
      pluginRuntime: runtime,
    });

    await expect(
      handlers["errorSources:testConnection"]?.({ id: "source-1" }),
    ).resolves.toEqual({
      success: true,
      provider: "posthog",
      organizationCount: 1,
      projectCount: 1,
    });

    const executionRequest = runtime.executeActionMock.mock.calls[0]?.[0];
    expect(executionRequest).toMatchObject({
      pluginId: "posthog",
      actionId: "query_issues",
      auth: {
        accessToken: "phx-token",
      },
    });
    expect(executionRequest?.input).toMatchObject({
      orgSlug: "org-1",
      projectIds: ["177710"],
      sourceType: "posthog",
    });
  });

  it("rejects failed organization-only plugin connection tests", async () => {
    const runtime = new TestPluginRuntimeService([
      {
        ...createPostHogPluginDescriptor(),
        actions: [createProviderAction("list_organizations")],
      },
    ]);
    runtime.executeActionMock.mockResolvedValue({
      pluginId: "posthog",
      actionId: "list_organizations",
      ok: false,
      status: 401,
      summary: "PostHog organizations unavailable.",
      data: [],
    });
    const oauthBindings = createDesktopOauthManagerBindings();
    const handlers = createDesktopErrorSourcesHandlers(createDb(), {
      OauthManagerService: oauthBindings.OauthManagerService,
      pluginRuntime: runtime,
    });

    await expect(
      handlers["errorSources:testConnection"]?.({ id: "source-1" }),
    ).rejects.toThrow("PostHog organizations unavailable.");
  });

  it("probes connections through matching code plugin actions", async () => {
    const runtime = new TestPluginRuntimeService([
      createPostHogPluginDescriptor(),
    ]);
    runtime.executeActionMock.mockImplementation((input) => {
      if (input.actionId === "list_organizations") {
        return Promise.resolve({
          pluginId: input.pluginId,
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
        pluginId: input.pluginId,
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
      pluginRuntime: runtime,
    });

    await expect(
      handlers["errorSources:probeConnection"]?.({
        pluginId: "posthog",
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

    expect(runtime.executeActionMock).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        pluginId: "posthog",
        actionId: "list_organizations",
        input: {},
      }),
    );
    const firstProbeRequest = runtime.executeActionMock.mock.calls[0]?.[0];
    expect(firstProbeRequest?.auth).toMatchObject({
      accessToken: "phx-token",
      baseUrl: "https://self-hosted.posthog.internal",
      orgSlug: "org-1",
    });
    expect(runtime.executeActionMock).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        pluginId: "posthog",
        actionId: "list_projects",
        input: { orgSlug: "org-1" },
      }),
    );
  });

  it("rejects failed plugin organization probe results", async () => {
    const runtime = new TestPluginRuntimeService([
      createPostHogPluginDescriptor(),
    ]);
    runtime.executeActionMock.mockResolvedValue({
      pluginId: "posthog",
      actionId: "list_organizations",
      ok: false,
      status: 401,
      summary: "Invalid PostHog token.",
      data: [],
    });
    const oauthBindings = createDesktopOauthManagerBindings();
    const handlers = createDesktopErrorSourcesHandlers(createDb(), {
      OauthManagerService: oauthBindings.OauthManagerService,
      pluginRuntime: runtime,
    });

    await expect(
      handlers["errorSources:probeConnection"]?.({
        pluginId: "posthog",
        sourceType: "posthog",
        setupValues: {
          authToken: "phx-token",
        },
      }),
    ).rejects.toThrow("Invalid PostHog token.");
  });

  it("rejects failed plugin project probe results", async () => {
    const runtime = new TestPluginRuntimeService([
      createPostHogPluginDescriptor(),
    ]);
    runtime.executeActionMock.mockImplementation((input) => {
      if (input.actionId === "list_organizations") {
        return Promise.resolve({
          pluginId: input.pluginId,
          actionId: input.actionId,
          ok: true,
          status: 200,
          summary: "Listed organizations.",
          data: [{ slug: "org-1", name: "Production" }],
        });
      }

      return Promise.resolve({
        pluginId: input.pluginId,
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
      pluginRuntime: runtime,
    });

    await expect(
      handlers["errorSources:probeConnection"]?.({
        pluginId: "posthog",
        sourceType: "posthog",
        setupValues: {
          authToken: "phx-token",
        },
      }),
    ).rejects.toThrow("PostHog projects unavailable.");
  });

  it("creates sources through matching code plugin metadata", async () => {
    vi.useFakeTimers();
    const runtime = new TestPluginRuntimeService([
      createPostHogPluginDescriptor(),
    ]);
    const { db, create } = createTestDb();
    const oauthBindings = createDesktopOauthManagerBindings();
    const handlers = createDesktopErrorSourcesHandlers(db, {
      OauthManagerService: oauthBindings.OauthManagerService,
      pluginRuntime: runtime,
    });

    await expect(
      handlers["errorSources:create"]?.({
        pluginId: "posthog",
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
      pluginId: "posthog",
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

    expect(runtime.executeActionMock).not.toHaveBeenCalled();

    const createCall = create.mock.calls[0]?.[0];
    expect(createCall).toBeDefined();
    expect(createCall?.data).toMatchObject({
      sourceType: "posthog",
      name: "Production PostHog",
      accessTokenRef: "phx-token",
      syncEnabled: false,
      autoDiagnosisEnabled: true,
    });
    expect(JSON.parse(String(createCall?.data.additionalMetadata))).toEqual({
      pluginId: "posthog",
    });
    expect(JSON.parse(String(createCall?.data.configuration))).toEqual({
      baseUrl: "https://eu.posthog.com",
      orgSlug: "org-1",
      projectIds: ["177710"],
    });
  });

  it("stores created source tokens outside the SQLite row", async () => {
    const runtime = new TestPluginRuntimeService([
      createPostHogPluginDescriptor(),
    ]);
    const { db, create } = createTestDb();
    const credentialsStore = {
      get: vi.fn(),
      set: vi.fn().mockResolvedValue(undefined),
      clear: vi.fn().mockResolvedValue(undefined),
    };
    const oauthBindings = createDesktopOauthManagerBindings();
    const handlers = createDesktopErrorSourcesHandlers(db, {
      OauthManagerService: oauthBindings.OauthManagerService,
      pluginRuntime: runtime,
      credentialsStore,
    });

    await handlers["errorSources:create"]?.({
      pluginId: "posthog",
      sourceType: "posthog",
      name: "Protected PostHog",
      setupValues: { authToken: "phx-token", baseUrl: undefined },
    });

    expect(credentialsStore.set).toHaveBeenCalledWith(expect.any(String), {
      accessToken: "phx-token",
      refreshToken: null,
    });
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          accessTokenRef: null,
          refreshTokenRef: null,
        }),
      }),
    );
  });

  it("updates sources through matching code plugin metadata", async () => {
    vi.useFakeTimers();
    const runtime = new TestPluginRuntimeService([
      createPostHogPluginDescriptor(),
    ]);
    const { db, update } = createTestDb();
    const oauthBindings = createDesktopOauthManagerBindings();
    const handlers = createDesktopErrorSourcesHandlers(db, {
      OauthManagerService: oauthBindings.OauthManagerService,
      pluginRuntime: runtime,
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
      pluginId: "posthog",
      sourceType: "posthog",
      configuration: {
        baseUrl: "https://self-hosted.posthog.internal",
        orgSlug: "org-1",
        projectIds: ["999"],
      },
    });

    expect(runtime.executeActionMock).not.toHaveBeenCalled();

    const updateCall = update.mock.calls[0]?.[0];
    expect(updateCall).toBeDefined();
    expect(JSON.parse(String(updateCall?.data.configuration))).toEqual({
      baseUrl: "https://self-hosted.posthog.internal",
      orgSlug: "org-1",
      projectIds: ["999"],
    });
  });

  it("clears stale OAuth refresh fields when setup replaces the access token", async () => {
    const runtime = new TestPluginRuntimeService([
      createPostHogPluginDescriptor(),
    ]);
    const { db, update } = createTestDb();
    const oauthBindings = createDesktopOauthManagerBindings();
    const handlers = createDesktopErrorSourcesHandlers(db, {
      OauthManagerService: oauthBindings.OauthManagerService,
      pluginRuntime: runtime,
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

    const updateCall = update.mock.calls[0]?.[0];
    expect(updateCall).toBeDefined();
    expect(updateCall?.data).toMatchObject({
      accessTokenRef: "manual-replacement-token",
      refreshTokenRef: null,
      expiresAt: null,
      grantedScopes: "[]",
    });
  });

  it("stores refresh-only setup in encrypted storage without persisting the token in SQLite", async () => {
    const runtime = new TestPluginRuntimeService([
      createPostHogPluginDescriptor(),
    ]);
    const { db, update } = createTestDb();
    const credentialsStore = {
      get: vi.fn().mockResolvedValue({
        accessToken: "existing-access-token",
        refreshToken: "existing-refresh-token",
      }),
      set: vi.fn().mockResolvedValue(undefined),
      clear: vi.fn().mockResolvedValue(undefined),
    };
    const oauthBindings = createDesktopOauthManagerBindings();
    const handlers = createDesktopErrorSourcesHandlers(db, {
      OauthManagerService: oauthBindings.OauthManagerService,
      pluginRuntime: runtime,
      credentialsStore,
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

    expect(credentialsStore.get).toHaveBeenCalledWith("source-1");
    expect(credentialsStore.set).toHaveBeenCalledWith("source-1", {
      accessToken: "existing-access-token",
      refreshToken: "new-refresh-token",
    });
    const updateCall = update.mock.calls[0]?.[0];
    expect(updateCall?.data.accessTokenRef).toBeUndefined();
    expect(updateCall?.data.refreshTokenRef).toBeNull();
  });

  it("clears stale plugin setup configuration fields on update", async () => {
    const runtime = new TestPluginRuntimeService([
      createPostHogPluginDescriptor(),
    ]);
    const { db, update } = createTestDb();
    const oauthBindings = createDesktopOauthManagerBindings();
    const handlers = createDesktopErrorSourcesHandlers(db, {
      OauthManagerService: oauthBindings.OauthManagerService,
      pluginRuntime: runtime,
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

    const updateCall = update.mock.calls[0]?.[0];
    expect(updateCall).toBeDefined();
    expect(JSON.parse(String(updateCall?.data.configuration))).toEqual({
      orgSlug: "org-1",
    });
  });

  it("completes OAuth for sources through matching code plugin metadata", async () => {
    vi.useFakeTimers();
    const runtime = new TestPluginRuntimeService([
      createPostHogPluginDescriptor(),
    ]);
    runtime.executeActionMock.mockResolvedValue({
      pluginId: "posthog",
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
    const { db, create } = createTestDb();
    const oauthBindings = createDesktopOauthManagerBindings();
    const handlers = createDesktopErrorSourcesHandlers(db, {
      OauthManagerService: oauthBindings.OauthManagerService,
      pluginRuntime: runtime,
    });

    await expect(
      handlers["errorSources:completeOAuth"]?.({
        pluginId: "posthog",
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
        pluginId: "posthog",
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

    expect(runtime.executeActionMock).toHaveBeenCalledTimes(1);
    const executionRequest = runtime.executeActionMock.mock.calls[0]?.[0];
    expect(executionRequest).toMatchObject({
      pluginId: "posthog",
      actionId: "exchange_code_for_token",
    });
    expect(executionRequest?.input).toMatchObject({
      code: "code-1",
      clientId: "client-id",
    });

    const createCall = create.mock.calls[0]?.[0];
    expect(createCall).toBeDefined();
    expect(createCall?.data).toMatchObject({
      sourceType: "posthog",
      name: "OAuth PostHog",
      accessTokenRef: "phx-oauth-token",
      refreshTokenRef: "phr-oauth-refresh-token",
      grantedScopes: JSON.stringify(["error_tracking:read", "project:read"]),
    });
    expect(JSON.parse(String(createCall?.data.configuration))).toEqual({
      baseUrl: "https://eu.posthog.com",
      oauthClientId: "client-id",
      projectIds: ["999"],
    });
  });

  it("persists custom plugin-owned configuration fields declared in setup metadata", async () => {
    vi.useFakeTimers();
    const runtime = new TestPluginRuntimeService([
      {
        id: "vendor-wazuh",
        name: "Vendor Wazuh",
        version: "1.0.0",
        description: "Custom Wazuh-flavored plugin",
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
      pluginRuntime: runtime,
    });

    await expect(
      handlers["errorSources:create"]?.({
        pluginId: "vendor-wazuh",
        sourceType: "wazuh",
        name: "Tenant Wazuh",
        setupValues: { authToken: "wazuh-token", tenantCode: "blue-team" },
      }),
    ).resolves.toMatchObject({
      pluginId: "vendor-wazuh",
      sourceType: "wazuh",
      name: "Tenant Wazuh",
      configuration: { tenantCode: "blue-team" },
    });
  });

  it("tests alert-search sources without requiring a saved source token", async () => {
    vi.useFakeTimers();
    const runtime = new TestPluginRuntimeService([
      {
        id: "wazuh",
        name: "Wazuh",
        version: "1.0.0",
        description: "Wazuh plugin",
        type: "data_source",
        metadata: { dataSource: { sourceType: "wazuh", setupFields: [] } },
        auth: { fields: [] },
        actions: [createProviderAction("search_alerts")],
      },
    ]);
    runtime.executeActionMock.mockResolvedValue({
      pluginId: "wazuh",
      actionId: "search_alerts",
      ok: true,
      status: 200,
      summary: "Fetched 0 Wazuh alert(s).",
      data: { issueCount: 0 },
    });
    const { db } = createTestDb();
    vi.mocked(db.errorSource.findUnique).mockResolvedValue({
      id: "source-wazuh",
      sourceType: "wazuh",
      name: "Production Wazuh",
      accessTokenRef: null,
      refreshTokenRef: null,
      expiresAt: null,
      grantedScopes: "[]",
      configuration: JSON.stringify({ baseUrl: "https://wazuh.example.com:9200/", indexPatterns: ["wazuh-alerts-*"] }),
      logLevelThreshold: "error",
      additionalMetadata: JSON.stringify({ pluginId: "wazuh" }),
      syncEnabled: true,
      autoDiagnosisEnabled: false,
      lastSyncAt: null,
      lastSyncStatus: null,
      lastSyncError: null,
      createdAt: "2026-06-28T00:00:00.000Z",
      updatedAt: "2026-06-28T00:00:00.000Z",
    } as never);
    const oauthBindings = createDesktopOauthManagerBindings();
    const handlers = createDesktopErrorSourcesHandlers(db, {
      OauthManagerService: oauthBindings.OauthManagerService,
      pluginRuntime: runtime,
    });

    await expect(handlers["errorSources:testConnection"]?.({ id: "source-wazuh" })).resolves.toEqual({
      success: true,
      provider: "wazuh",
      organizationCount: 0,
      projectCount: 0,
    });
    expect(runtime.executeActionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        pluginId: "wazuh",
        actionId: "search_alerts",
        input: {
          query: "*",
          limit: 1,
          sourceId: "source-wazuh",
          sourceName: "Production Wazuh",
          sourceType: "wazuh",
          indexPattern: "wazuh-alerts-*",
        },
      }),
    );
  });

  it("returns a clean disconnected result when plugin auth is still incomplete", async () => {
    const runtime = new TestPluginRuntimeService([createPostHogPluginDescriptor()]);
    runtime.executeActionMock.mockRejectedValue(new Error("accessToken is required"));
    const oauthBindings = createDesktopOauthManagerBindings();
    const handlers = createDesktopErrorSourcesHandlers(createDb(), {
      OauthManagerService: oauthBindings.OauthManagerService,
      pluginRuntime: runtime,
    });

    await expect(handlers["errorSources:testConnection"]?.({ id: "source-1" })).resolves.toEqual({
      success: false,
      provider: "posthog",
      organizationCount: 0,
      projectCount: 0,
    });
  });

  it.each([
    { handler: "errorSources:testConnection", plugin: "posthog", input: { id: "source-1" } },
    {
      handler: "errorSources:probeConnection",
      plugin: "posthog",
      input: { pluginId: "posthog", sourceType: "posthog", setupValues: { accessToken: "phx-token" } },
    },
    {
      handler: "errorSources:create",
      plugin: "github",
      input: {
        pluginId: "github",
        sourceType: "github",
        name: "GitHub Issues",
        setupValues: { accessToken: "gh-token" },
        configuration: { defaultQuery: "is:issue is:open" },
      },
    },
    { handler: "errorSources:update", plugin: "posthog", input: { id: "source-1", setupValues: { projectIds: ["999"] } } },
    {
      handler: "errorSources:completeOAuth",
      plugin: "posthog",
      input: { pluginId: "posthog", sourceType: "posthog", code: "code-1", state: "state-1" },
    },
  ] as const)("rejects $handler without a matching code plugin", async ({ handler, plugin, input }) => {
    const runtime = new TestPluginRuntimeService([]);
    const { db, create, update } = createTestDb();
    const oauthBindings = createDesktopOauthManagerBindings();
    const handlers = createDesktopErrorSourcesHandlers(db, {
      OauthManagerService: oauthBindings.OauthManagerService,
      pluginRuntime: runtime,
    });

    await expect(handlers[handler]?.(input as never)).rejects.toThrow(
      `Error source plugin "${plugin}" does not match source type ${plugin}`,
    );
    expect(runtime.executeActionMock).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });
});
