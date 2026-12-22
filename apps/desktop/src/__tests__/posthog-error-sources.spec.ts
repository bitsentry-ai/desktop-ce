import type { JsonObject } from "@bitsentry-ce/core/shared/json";
import { EventEmitter } from 'events'
import path from 'path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  createErrorSourceSchema,
} from '@bitsentry-ce/core/features/error-sources'
import {
  OauthManagerService,
} from '../main/features/error-sources/services/oauth-manager.service'
import type { DbRow } from '@bitsentry-ce/core/features/desktop/desktop-database-client'
import type { DesktopOAuthSettingsDatabase } from '@bitsentry-ce/core/features/error-sources/desktop-oauth-manager'
import type { OAuthProviderConfig } from '@bitsentry-ce/core/features/error-sources/desktop-oauth-manager'
import {
  DesktopPluginRuntimeService,
  type DesktopPluginExecutionRequest,
  type DesktopPluginExecutionResult,
  DesktopPluginDescriptor,
} from '@bitsentry-ce/core/features/plugins'
import { createDesktopNodePluginRuntimeService } from '@bitsentry-ce/core/features/plugins/node'

function spawnBrowser() {
  const child = Object.assign(new EventEmitter(), { unref: () => undefined })
  queueMicrotask(() => {
    child.emit('spawn')
  })
  return child
}

type SettingDb = { db: DesktopOAuthSettingsDatabase; stored: () => JsonObject[] }

function settingDb(): SettingDb {
  const rows = new Map<string, DbRow>()
  return {
    stored: () => [...rows.values()].map((row) => asRecord(JSON.parse(String(row.value)))),
    db: {
      setting: {
        findMany: async () => [],
        findUnique: async ({ where }) => rows.get(String(where.key)) ?? null,
        upsert: async ({ where, create }) => {
          rows.set(String(where.key), create)
          return create
        },
        delete: async ({ where }) => {
          rows.delete(String(where.key))
          return {}
        },
      },
    },
  }
}

function asRecord(value: unknown): JsonObject {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return {}
  }

  return value as JsonObject
}

function requestBodyText(body: BodyInit | null | undefined): string {
  if (typeof body === 'string') {
    return body
  }

  if (body instanceof URLSearchParams) {
    return body.toString()
  }

  throw new Error('Expected request body to be form encoded text')
}

interface ReceivedRequest {
  url: unknown
  method: string | undefined
  authorization: string | null
  body: string | undefined
}

function receiveRequests(reply: JsonObject): ReceivedRequest[] {
  const received: ReceivedRequest[] = []
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    received.push({
      url,
      method: init?.method,
      authorization: new Headers(init?.headers).get('Authorization'),
      body: init?.body == null ? undefined : requestBodyText(init.body),
    })
    return Response.json(reply)
  })
  return received
}

const posthogOauthConfig: OAuthProviderConfig = {
  envClientIdName: 'POSTHOG_OAUTH_CLIENT_ID',
  envClientSecretName: 'POSTHOG_OAUTH_CLIENT_SECRET',
  envRedirectUriName: 'POSTHOG_OAUTH_REDIRECT_URI',
  defaultRedirectUri: 'bitsentry-desktop-ce://oauth/callback',
  scopes: ['organization:read', 'project:read', 'query:read'],
  publicClient: true,
}

function createPluginRuntime(
  descriptors: DesktopPluginDescriptor[],
  executeAction?: (
    input: DesktopPluginExecutionRequest,
  ) => Promise<DesktopPluginExecutionResult>,
): DesktopPluginRuntimeService {
  return new (class TestPluginRuntimeService extends DesktopPluginRuntimeService {
    listPlugins() {
      return descriptors
    }

    getPlugin(pluginId: string) {
      return descriptors.find((plugin) => plugin.id === pluginId) ?? null
    }

    executeAction(
      input: DesktopPluginExecutionRequest,
    ): Promise<DesktopPluginExecutionResult> {
      if (executeAction !== undefined) {
        return executeAction(input)
      }

      return Promise.reject(
        new Error('executeAction is not used by these PostHog OAuth tests'),
      )
    }
  })()
}

function createOAuthDescriptor(input: {
  pluginId: string
  sourceType: 'github' | 'posthog'
  oauth?: OAuthProviderConfig
}): DesktopPluginDescriptor {
  return {
    id: input.pluginId,
    name: input.pluginId,
    version: 'test',
    description: `${input.pluginId} OAuth test plugin`,
    type: "data_source",
    metadata: {
      dataSource: {
        sourceType: input.sourceType,
        oauth: input.oauth,
        setupFields: [],
      },
    },
    auth: {
      fields: [],
    },
    actions: [
      'build_authorize_url',
      'exchange_code_for_token',
      'refresh_token',
    ].map((id) => ({
      id,
      title: id,
      description: `${id} action.`,
      riskLevel: 'read',
      fields: [],
    })),
  }
}

function createRepoPluginRuntime() {
  return createDesktopNodePluginRuntimeService([
    path.resolve(process.cwd(), '../../packages/plugins'),
  ])
}

describe('posthog error source support', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('accepts PostHog code-plugin create inputs in the shared schema', () => {
    expect(
      createErrorSourceSchema.parse({
        pluginId: 'posthog',
        sourceType: 'posthog',
        name: 'Production PostHog',
        setupValues: {
          authToken: 'phx-token',
          baseUrl: 'https://eu.posthog.com',
          projectIds: ['123', '456'],
        },
      }),
    ).toMatchObject({
      pluginId: 'posthog',
      sourceType: 'posthog',
      setupValues: {
        authToken: 'phx-token',
        baseUrl: 'https://eu.posthog.com',
        projectIds: ['123', '456'],
      },
    })
  })

  it('accepts first-party code-plugin create inputs in the shared schema', () => {
    expect(
      createErrorSourceSchema.parse({
        pluginId: 'github',
        sourceType: 'github',
        name: 'GitHub Issues',
        setupValues: {
          owner: 'bitsentry-ai',
          repo: 'monorepo',
        },
        configuration: {
          defaultQuery: 'is:issue is:open',
        },
      }),
    ).toMatchObject({
      pluginId: 'github',
      sourceType: 'github',
      name: 'GitHub Issues',
      logLevelThreshold: 'error',
      syncEnabled: true,
      autoDiagnosisEnabled: true,
    })
  })

  it('fetches PostHog project details through a project-based endpoint', async () => {
    const received = receiveRequests({ id: 177710, name: 'Default project', organization: 'org-1' })

    const runtime = createRepoPluginRuntime()
    const result = await runtime.executeAction({
      pluginId: 'posthog',
      actionId: 'get_project',
      auth: {
        accessToken: 'phx-token',
        baseUrl: 'https://eu.posthog.com',
      },
      input: {
        projectId: '177710',
      },
    })

    expect(result.data).toEqual({
      id: '177710',
      slug: '177710',
      name: 'Default project',
      organizationId: 'org-1',
    })
    expect(received).toMatchObject([
      {
        url: 'https://eu.posthog.com/api/projects/177710/',
        authorization: 'Bearer phx-token',
      },
    ])
  })

  it('routes PostHog OAuth authorize and token requests through the selected base URL', async () => {
    const runtime = createRepoPluginRuntime()

    const authorizeResult = await runtime.executeAction({
      pluginId: 'posthog',
      actionId: 'build_authorize_url',
      auth: {
        baseUrl: 'https://eu.posthog.com',
      },
      input: {
        clientId: 'client-id',
        redirectUri: 'bitsentry-desktop-ce://oauth/callback',
        scopes: ['project:read', 'query:read'],
        state: 'state-1',
        codeChallenge: 'challenge-1',
      },
    })
    const authorizeUrl = new URL(String(asRecord(authorizeResult.data).authUrl))
    expect(authorizeUrl.origin).toBe('https://eu.posthog.com')
    expect(authorizeUrl.pathname).toBe('/oauth/authorize/')
    expect(authorizeUrl.searchParams.get('client_id')).toBe('client-id')

    const received = receiveRequests({
      access_token: 'phx-access-token',
      refresh_token: 'phr-refresh-token',
      expires_in: 3600,
      scope: 'project:read query:read',
    })

    await expect(
      runtime.executeAction({
        pluginId: 'posthog',
        actionId: 'exchange_code_for_token',
        auth: {
          baseUrl: 'https://eu.posthog.com',
        },
        input: {
          clientId: 'client-id',
          clientSecret: '',
          code: 'code-1',
          redirectUri: 'bitsentry-desktop-ce://oauth/callback',
          codeVerifier: 'verifier-1',
        },
      }),
    ).resolves.toMatchObject({
      data: {
        accessToken: 'phx-access-token',
        refreshToken: 'phr-refresh-token',
      },
    })

    await runtime.executeAction({
      pluginId: 'posthog',
      actionId: 'refresh_token',
      auth: {
        baseUrl: 'https://eu.posthog.com',
      },
      input: {
        clientId: 'client-id',
        clientSecret: '',
        refreshToken: 'phr-refresh-token',
      },
    })

    expect(received).toMatchObject([
      {
        url: 'https://eu.posthog.com/oauth/token/',
        method: 'POST',
        body: expect.stringContaining('grant_type=authorization_code'),
      },
      {
        url: 'https://eu.posthog.com/oauth/token/',
        method: 'POST',
        body: expect.stringContaining('grant_type=refresh_token'),
      },
    ])
  })

  it('starts OAuth for index-installed plugin source types', async () => {
    const { db, stored } = settingDb()
    const received: DesktopPluginExecutionRequest[] = []
    const executeAction = async (input: DesktopPluginExecutionRequest): Promise<DesktopPluginExecutionResult> => {
      received.push(input)
      return {
        pluginId: 'github',
        actionId: 'build_authorize_url',
        ok: true,
        status: 200,
        summary: 'Built authorize URL',
        data: {
          authUrl: 'https://github.com/login/oauth/authorize?state=state-1',
        },
      }
    }
    const manager = new OauthManagerService(
      db,
      createPluginRuntime([
        createOAuthDescriptor({
          pluginId: 'github',
          sourceType: 'github',
          oauth: {
            envClientIdName: 'GITHUB_OAUTH_CLIENT_ID',
            envClientSecretName: 'GITHUB_OAUTH_CLIENT_SECRET',
            envRedirectUriName: 'GITHUB_OAUTH_REDIRECT_URI',
            defaultRedirectUri: 'bitsentry-desktop-ce://oauth/callback',
            scopes: ['repo'],
            publicClient: false,
          },
        }),
      ], executeAction),
      { spawnProcess: spawnBrowser },
    )

    const initiated = await manager.initiateOAuth('github', {
      pluginId: 'github',
      clientId: 'client-id',
    })

    expect(initiated.authUrl).toBe('https://github.com/login/oauth/authorize?state=state-1')
    expect(received).toMatchObject([
      {
        pluginId: 'github',
        actionId: 'build_authorize_url',
        input: {
          clientId: 'client-id',
          redirectUri: 'bitsentry-desktop-ce://oauth/callback',
          scopes: ['repo'],
        },
      },
    ])
    expect(stored()).toMatchObject([{ sourceType: 'github', pluginId: 'github' }])
  })

  it('starts OAuth for code plugins without host-owned base URL restrictions', async () => {
    const { db, stored } = settingDb()
    const received: DesktopPluginExecutionRequest[] = []
    const executeAction = async (input: DesktopPluginExecutionRequest): Promise<DesktopPluginExecutionResult> => {
      received.push(input)
      return {
        pluginId: 'posthog',
        actionId: 'build_authorize_url',
        ok: true,
        status: 200,
        summary: 'Built authorize URL',
        data: {
          authUrl: 'https://posthog.example/oauth?state=state-1',
        },
      }
    }
    const manager = new OauthManagerService(
      db,
      createPluginRuntime([
        createOAuthDescriptor({
          pluginId: 'posthog',
          sourceType: 'posthog',
          oauth: posthogOauthConfig,
        }),
      ], executeAction),
      { spawnProcess: spawnBrowser },
    )

    const initiated = await manager.initiateOAuth('posthog', {
      pluginId: 'posthog',
      clientId: 'client-id',
      baseUrl: 'https://self-hosted.posthog.internal',
    })

    expect(initiated.authUrl).toBe('https://posthog.example/oauth?state=state-1')
    expect(received).toMatchObject([
      {
        pluginId: 'posthog',
        actionId: 'build_authorize_url',
        auth: { baseUrl: 'https://self-hosted.posthog.internal' },
        input: { clientId: 'client-id' },
      },
    ])
    expect(stored()).toMatchObject([
      {
        sourceType: 'posthog',
        pluginId: 'posthog',
        providerBaseUrl: 'https://self-hosted.posthog.internal',
      },
    ])
  })

  it('rejects code plugins without plugin OAuth metadata', async () => {
    const { db, stored } = settingDb()
    const manager = new OauthManagerService(
      db,
      createPluginRuntime([
        createOAuthDescriptor({
          pluginId: 'posthog',
          sourceType: 'posthog',
        }),
      ]),
    )

    await expect(
      manager.initiateOAuth('posthog', {
        pluginId: 'posthog',
        clientId: 'client-id',
        baseUrl: 'https://eu.posthog.com',
      }),
    ).rejects.toThrow('OAuth is not configured for source type: posthog')
    expect(stored()).toEqual([])
  })

  it('preserves the selected PostHog base URL across OAuth state and token exchange', async () => {
    const { db, stored } = settingDb()
    const manager = new OauthManagerService(
      db,
      createRepoPluginRuntime(),
      { spawnProcess: spawnBrowser },
    )

    const initiated = await manager.initiateOAuth('posthog', {
      pluginId: 'posthog',
      clientId: 'client-id',
      baseUrl: 'https://eu.posthog.com',
    })

    expect(new URL(initiated.authUrl).origin).toBe('https://eu.posthog.com')
    expect(stored()).toMatchObject([
      {
        sourceType: 'posthog',
        pluginId: 'posthog',
        providerBaseUrl: 'https://eu.posthog.com',
      },
    ])

    const received = receiveRequests({
      access_token: 'phx-access-token',
      refresh_token: 'phr-refresh-token',
    })

    await manager.completeOAuth('posthog', {
      pluginId: 'posthog',
      code: 'code-1',
      state: initiated.state,
      clientId: 'client-id',
    })

    expect(received).toMatchObject([
      {
        url: 'https://eu.posthog.com/oauth/token/',
        method: 'POST',
        body: expect.stringContaining('code=code-1'),
      },
    ])
  })
})
