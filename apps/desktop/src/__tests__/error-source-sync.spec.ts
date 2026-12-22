import type { JsonObject } from "@bitsentry-ce/core/shared/json";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ErrorSourceSyncService } from "@bitsentry-ce/core/features/error-sources/desktop-error-source-sync.service";
import type { UpsertErrorIssueInput } from "@bitsentry-ce/core/features/error-sources/desktop-sqlite-error-issues.adapter";
import type {
  ErrorIssue,
  ErrorSource,
} from "@bitsentry-ce/core/features/error-sources/desktop-error-sources.types";
import {
  DesktopPluginRuntimeService,
  type DesktopPluginDescriptor,
  type DesktopPluginExecutionRequest,
  type DesktopPluginExecutionResult,
} from "@bitsentry-ce/core/features/plugins";
import { createDesktopNodePluginRuntimeService } from "@bitsentry-ce/core/features/plugins/node";
import path from "path";

class TestPluginRuntimeService extends DesktopPluginRuntimeService {
  readonly executeActionMock =
    vi.fn<
      (
        input: DesktopPluginExecutionRequest,
        options?: { signal?: AbortSignal },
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

  override executeAction(
    input: DesktopPluginExecutionRequest,
    options?: { signal?: AbortSignal },
  ): Promise<DesktopPluginExecutionResult> {
    return this.executeActionMock(input, options);
  }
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
        oauth: {
          envClientIdName: "POSTHOG_OAUTH_CLIENT_ID",
          envClientSecretName: "POSTHOG_OAUTH_CLIENT_SECRET",
          publicClient: false,
        },
        setupFields: [
          {
            key: "accessToken",
            label: "API key",
            required: true,
            control: "password",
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
      createProviderAction("refresh_token"),
      createProviderAction("list_issues"),
    ],
  };
}

function createSentryPluginDescriptor(): DesktopPluginDescriptor {
  return {
    id: "sentry",
    name: "Sentry",
    version: "1.0.0",
    description: "Sentry code plugin.",
    type: "data_source",
    metadata: {
      dataSource: {
        sourceType: "sentry",
        setupFields: [
          {
            key: "accessToken",
            label: "Auth token",
            required: true,
            control: "password",
          },
        ],
      },
    },
    auth: {
      fields: [
        {
          key: "accessToken",
          label: "Auth token",
          type: "string",
          required: true,
        },
      ],
    },
    actions: [createProviderAction("list_issues")],
  };
}

function makeSource(overrides: Partial<ErrorSource> = {}): ErrorSource {
  return {
    id: "source-sentry",
    sourceType: "sentry",
    name: "Jagad",
    accessTokenRef: "token",
    refreshTokenRef: null,
    expiresAt: null,
    grantedScopes: [],
    configuration: {
      orgSlug: "jagad",
      projectIds: ["4504367120777216"],
    },
    logLevelThreshold: "error",
    additionalMetadata: null,
    syncEnabled: true,
    autoDiagnosisEnabled: false,
    lastSyncAt: null,
    lastSyncStatus: null,
    lastSyncError: null,
    createdAt: "2026-06-01T00:00:00.000Z",
    updatedAt: "2026-06-01T00:00:00.000Z",
    ...overrides,
  };
}

function nullable<T>(value: T | null | undefined): T | null {
  return value ?? null;
}

function makeIssue(input: UpsertErrorIssueInput): ErrorIssue {
  return {
    id: `local-${input.externalIssueId}`,
    sourceId: input.sourceId,
    externalIssueId: input.externalIssueId,
    externalShortId: nullable(input.externalShortId),
    title: input.title,
    culprit: nullable(input.culprit),
    type: nullable(input.type),
    metadata: nullable(input.metadata),
    projectIdentifier: nullable(input.projectIdentifier),
    level: input.level,
    status: input.status,
    isUnhandled: nullable(input.isUnhandled),
    firstSeen: input.firstSeen,
    lastSeen: input.lastSeen,
    eventCount: input.eventCount,
    userCount: nullable(input.userCount),
    tags: nullable(input.tags),
    environment: nullable(input.environment),
    release: nullable(input.release),
    platform: nullable(input.platform),
    additionalMetadata: nullable(input.additionalMetadata),
    diagnosisStatus: null,
    diagnosisResult: null,
    createdAt: "2026-06-01T00:00:00.000Z",
    updatedAt: "2026-06-01T00:00:00.000Z",
  };
}

function createSync(initial: ErrorSource, runtime: DesktopPluginRuntimeService) {
  const source = { ...initial };
  const issues: ErrorIssue[] = [];
  const eventIds: string[] = [];
  const service = new ErrorSourceSyncService(
    {
      findById: async () => ({ ...source }),
      findSyncEnabled: async () => [{ ...source }],
      updateSyncStatus: async (_id, status) => {
        source.lastSyncStatus = status;
      },
      update: async (changes) => Object.assign(source, changes),
    },
    {
      upsert: async (input) => {
        const issue = makeIssue(input);
        issues.push(issue);
        return issue;
      },
    },
    {
      upsert: vi.fn(),
      upsertMany: async (inputs) => {
        eventIds.push(...inputs.map((input) => input.externalEventId));
      },
    },
    runtime,
  );
  return { service, stored: { source, issues, eventIds } };
}

describe("Sentry external source sync", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("requires sync to run through a matching code plugin", async () => {
    const source = makeSource();
    const { service, stored } = createSync(
      source,
      new TestPluginRuntimeService([]),
    );

    await expect(service.syncSourceById(source.id)).rejects.toThrow(
      'Error source plugin "sentry" does not match source type sentry',
    );
    expect(stored.source).toMatchObject({
      lastSyncStatus: "failed",
      lastSyncError:
        'Error source plugin "sentry" does not match source type sentry',
    });
  });

  it("queries Sentry by last seen when doing incremental source sync", async () => {
    const requestedUrls: string[] = [];
    vi.stubGlobal("fetch", async (url: string | URL) => {
      requestedUrls.push(decodeURIComponent(String(url)));
      return Response.json([]);
    });

    const pluginDirectory = path.resolve(
      process.cwd(),
      "../../packages/plugins",
    );
    const pluginRuntime = createDesktopNodePluginRuntimeService([
      pluginDirectory,
    ]);
    await pluginRuntime.executeAction({
      pluginId: "sentry",
      actionId: "list_issues",
      auth: {
        accessToken: "token",
      },
      input: {
        orgSlug: "jagad",
        projectIds: ["4504367120777216"],
        since: "2026-06-01T08:00:00.000Z",
        limit: 20,
      },
    });

    expect(requestedUrls).toEqual([
      expect.stringContaining("query=lastSeen:>=2026-06-01T08:00:00.000Z"),
    ]);
    expect(requestedUrls[0]).toContain("limit=20");
    expect(requestedUrls[0]).toContain("project=4504367120777216");
  });

  it("syncs sources through matching code plugin actions", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-01T09:00:00.000Z"));

    const source = makeSource({
      id: "source-posthog",
      sourceType: "posthog",
      name: "Production PostHog",
      accessTokenRef: "stale-token",
      refreshTokenRef: "stored-refresh-token",
      expiresAt: "2026-06-01T08:59:00.000Z",
      additionalMetadata: { pluginId: "posthog" },
      configuration: {
        orgSlug: "jagad",
        projectIds: ["4504367120777216"],
        projectSlugs: ["frontend"],
        oauthClientId: "posthog-client-id",
        oauthClientSecret: "posthog-client-secret",
      },
      lastSyncAt: "2026-06-01T08:30:00.000Z",
    });
    const runtime = new TestPluginRuntimeService([
      createPostHogPluginDescriptor(),
    ]);
    runtime.executeActionMock.mockImplementation((request) => {
      if (request.actionId === "refresh_token") {
        if (request.input?.refreshToken !== "stored-refresh-token") {
          return Promise.reject(new Error("Unknown refresh token"));
        }
        return Promise.resolve({
          pluginId: "posthog",
          actionId: "refresh_token",
          ok: true,
          status: 200,
          summary: "Refreshed PostHog token.",
          data: {
            accessToken: "refreshed-access-token",
            refreshToken: "rotated-refresh-token",
            expiresIn: 3600,
          },
        });
      }

      if (request.auth?.accessToken !== "refreshed-access-token") {
        return Promise.reject(new Error("Expired access token"));
      }
      return Promise.resolve({
        pluginId: "posthog",
        actionId: "list_issues",
        ok: true,
        status: 200,
        summary: "Listed PostHog issues.",
        data: {
          issues: [],
          hasMore: false,
        },
      });
    });
    const { service, stored } = createSync(source, runtime);

    const result = await service.syncSourceById(source.id);

    expect(result).toEqual({
      sourceId: source.id,
      syncedIssues: 0,
      syncedEvents: 0,
    });
    expect(stored.source).toMatchObject({
      accessTokenRef: "refreshed-access-token",
      refreshTokenRef: "rotated-refresh-token",
      lastSyncStatus: "success",
      lastSyncError: null,
      lastSyncAt: "2026-06-01T09:00:00.000Z",
    });
  });

  it("preserves plugin issue first-seen timestamps separately from last-seen timestamps", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-01T09:00:00.000Z"));

    const source = makeSource({
      id: "source-posthog",
      sourceType: "posthog",
      name: "Production PostHog",
      additionalMetadata: { pluginId: "posthog" },
      lastSyncAt: "2026-06-01T08:30:00.000Z",
    });
    const runtime = new TestPluginRuntimeService([
      createPostHogPluginDescriptor(),
    ]);
    runtime.executeActionMock.mockResolvedValue({
      pluginId: "posthog",
      actionId: "list_issues",
      ok: true,
      status: 200,
      summary: "Listed PostHog issues.",
      data: {
        issues: [
          {
            id: "issue-1",
            title: "Checkout failed",
            level: "error",
            firstSeen: "2026-05-01T08:00:00.000Z",
            lastSeen: "2026-06-01T08:45:00.000Z",
          },
        ],
        hasMore: false,
      },
    });
    const { service, stored } = createSync(source, runtime);

    await expect(service.syncSourceById(source.id)).resolves.toMatchObject({
      syncedIssues: 1,
    });
    expect(stored.issues).toMatchObject([
      {
        externalIssueId: "issue-1",
        firstSeen: "2026-05-01T08:00:00.000Z",
        lastSeen: "2026-06-01T08:45:00.000Z",
      },
    ]);
  });

  it("continues plugin issue pagination across empty pages with cursors", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-01T09:00:00.000Z"));

    const source = makeSource({
      id: "source-posthog",
      sourceType: "posthog",
      name: "Production PostHog",
      additionalMetadata: { pluginId: "posthog" },
      lastSyncAt: "2026-06-01T08:30:00.000Z",
    });
    const runtime = new TestPluginRuntimeService([
      createPostHogPluginDescriptor(),
    ]);
    const filteredPage = {
      issues: [],
      hasMore: true,
      nextCursor: "cursor-after-filtered-page",
    };
    const lastPage = {
      issues: [
        {
          id: "issue-1",
          title: "Unfiltered issue",
          level: "error",
          lastSeen: "2026-06-01T08:45:00.000Z",
        },
      ],
      hasMore: false,
    };
    runtime.executeActionMock.mockImplementation(async (request) => ({
      pluginId: "posthog",
      actionId: "list_issues",
      ok: true,
      status: 200,
      summary: "Listed PostHog issues.",
      data: request.input?.cursor === filteredPage.nextCursor ? lastPage : filteredPage,
    }));
    const { service, stored } = createSync(source, runtime);

    await expect(service.syncSourceById(source.id)).resolves.toMatchObject({
      syncedIssues: 1,
    });
    expect(stored.issues.map((issue) => issue.externalIssueId)).toEqual([
      "issue-1",
    ]);
  });

  const issuePage = (hasMore: boolean): DesktopPluginExecutionResult => ({
    pluginId: "posthog",
    actionId: "list_issues",
    ok: true,
    status: 200,
    summary: "Listed PostHog issues.",
    data: {
      issues: [{ id: "issue-1", title: "Repeated issue", level: "error", lastSeen: "2026-06-01T08:45:00.000Z" }],
      hasMore,
      ...(hasMore ? { nextCursor: "next-page" } : {}),
    },
  });
  const failedPage = (actionId: string, summary: string, data: JsonObject): DesktopPluginExecutionResult => ({
    pluginId: "posthog",
    actionId,
    ok: false,
    status: 500,
    summary,
    data: { ...data, hasMore: false },
  });
  const eventPage = (): DesktopPluginExecutionResult => ({
    pluginId: "posthog",
    actionId: "list_issue_events",
    ok: true,
    status: 200,
    summary: "Listed PostHog issue events.",
    data: {
      events: [{ id: crypto.randomUUID(), timestamp: "2026-06-01T08:45:00.000Z", message: "Repeated event" }],
      hasMore: true,
      nextCursor: "next-event-page",
    },
  });
  const issuesThenEvents = (events: () => DesktopPluginExecutionResult) =>
    (request: DesktopPluginExecutionRequest) =>
      request.actionId === "list_issues" ? issuePage(false) : events();

  it.each([
    {
      failure: "an issue page with ok false",
      withEvents: false,
      respond: () => failedPage("list_issues", "PostHog provider returned HTTP 500.", { issues: [] }),
      thrown: "PostHog provider returned HTTP 500.",
      lastSyncError: 'Plugin "posthog" failed to list issues for source sync: PostHog provider returned HTTP 500.',
    },
    {
      failure: "the issue page cap",
      withEvents: false,
      respond: () => issuePage(true),
      thrown: "Plugin sync reached the 10 page limit before all issues were fetched.",
      lastSyncError: "Plugin sync reached the 10 page limit before all issues were fetched.",
    },
    {
      failure: "the event page cap",
      withEvents: true,
      respond: issuesThenEvents(eventPage),
      thrown: "Plugin sync reached the 10 event page limit before all events were fetched.",
      lastSyncError: "Plugin sync reached the 10 event page limit before all events were fetched.",
    },
    {
      failure: "an event page with ok false",
      withEvents: true,
      respond: issuesThenEvents(() => failedPage("list_issue_events", "PostHog event API returned HTTP 500.", { events: [] })),
      thrown: "PostHog event API returned HTTP 500.",
      lastSyncError: 'Plugin "posthog" failed to list issue events for source sync: PostHog event API returned HTTP 500.',
    },
  ])("fails a plugin sync on $failure without advancing the watermark", async ({ withEvents, respond, thrown, lastSyncError }) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-01T09:00:00.000Z"));

    const source = makeSource({
      id: "source-posthog",
      sourceType: "posthog",
      name: "Production PostHog",
      additionalMetadata: { pluginId: "posthog" },
      lastSyncAt: "2026-06-01T08:30:00.000Z",
    });
    const descriptor = createPostHogPluginDescriptor();
    let testDescriptor = descriptor;
    if (withEvents) {
      testDescriptor = {
        ...descriptor,
        actions: [...descriptor.actions, createProviderAction("list_issue_events")],
      };
    }
    const runtime = new TestPluginRuntimeService([testDescriptor]);
    runtime.executeActionMock.mockImplementation(async (request) => respond(request));
    const { service, stored } = createSync(source, runtime);

    await expect(service.syncSourceById(source.id)).rejects.toThrow(thrown);
    expect(stored.source).toMatchObject({
      lastSyncStatus: "failed",
      lastSyncError,
      lastSyncAt: "2026-06-01T08:30:00.000Z",
    });
  });
});

describe("plugin issue event sync fan-out", () => {
  function readIssueId(request: DesktopPluginExecutionRequest): string {
    const issueId = request.input?.issueId;
    return typeof issueId === "string" ? issueId : "";
  }

  function listedEventsDescriptor(): DesktopPluginDescriptor {
    const descriptor = createSentryPluginDescriptor();
    return {
      ...descriptor,
      actions: [...descriptor.actions, createProviderAction("list_issue_events")],
    };
  }

  function issuesResult(count: number): DesktopPluginExecutionResult {
    return {
      pluginId: "sentry",
      actionId: "list_issues",
      ok: true,
      status: 200,
      summary: "Listed issues.",
      data: {
        issues: Array.from({ length: count }, (_, index) => ({
          id: `issue-${String(index)}`,
          title: `Issue ${String(index)}`,
          level: "error",
          lastSeen: "2026-06-01T08:45:00.000Z",
        })),
        hasMore: false,
      },
    };
  }

  function eventsResult(issueId: string): DesktopPluginExecutionResult {
    return {
      pluginId: "sentry",
      actionId: "list_issue_events",
      ok: true,
      status: 200,
      summary: "Listed events.",
      data: { events: [{ id: `${issueId}-event`, level: "error", message: "boom" }], hasMore: false },
    };
  }

  it("stores every event of every issue", async () => {
    const runtime = new TestPluginRuntimeService([listedEventsDescriptor()]);
    runtime.executeActionMock.mockImplementation(async (input) =>
      input.actionId === "list_issues" ? issuesResult(20) : eventsResult(readIssueId(input)),
    );
    const { service, stored } = createSync(makeSource(), runtime);

    await expect(service.syncSourceById("source-sentry")).resolves.toMatchObject({ syncedIssues: 20, syncedEvents: 20 });
    expect(new Set(stored.eventIds).size).toBe(20);
    expect(stored.source.lastSyncStatus).toBe("success");
  });

  it("stores events once for an issue that pagination returns twice", async () => {
    const runtime = new TestPluginRuntimeService([listedEventsDescriptor()]);
    runtime.executeActionMock.mockImplementation(async (input) => {
      if (input.actionId !== "list_issues") return eventsResult(readIssueId(input));
      const result = issuesResult(2);
      const issues = (result.data as { issues: unknown[] }).issues;
      return { ...result, data: { issues: [...issues, issues[0]], hasMore: false } };
    });
    const { service, stored } = createSync(makeSource(), runtime);

    await expect(service.syncSourceById("source-sentry")).resolves.toMatchObject({ syncedIssues: 2, syncedEvents: 2 });
    expect(stored.eventIds.sort()).toEqual(["issue-0-event", "issue-1-event"]);
  });

  it("fails and keeps the watermark after one issue fails", async () => {
    const runtime = new TestPluginRuntimeService([listedEventsDescriptor()]);
    runtime.executeActionMock.mockImplementation(async (input, options) => {
      if (input.actionId === "list_issues") return issuesResult(20);
      if (readIssueId(input) === "issue-2") throw new Error("upstream returned 429");
      await new Promise<void>((resolve) => {
        options?.signal?.addEventListener("abort", () => { resolve(); });
      });
      throw new Error("aborted");
    });
    const { service, stored } = createSync(makeSource(), runtime);

    await expect(service.syncSourceById("source-sentry")).rejects.toThrow("upstream returned 429");
    expect(stored.source).toMatchObject({ lastSyncStatus: "failed", lastSyncAt: null });
  });
});
