import type { JsonObject } from "@bitsentry-ce/core/shared/json";
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  refreshSourceAccessToken,
  type DesktopOAuthSource,
} from '@bitsentry-ce/core/features/error-sources/refresh-source-access-token'
import type { ErrorSourceCredentials, ErrorSourceCredentialsStore } from '@bitsentry-ce/core/features/error-sources/resolve-error-source-credentials'
import {
  DesktopPluginRuntimeService,
  type DesktopPluginDescriptor,
  type DesktopPluginExecutionRequest,
  type DesktopPluginExecutionResult,
} from '@bitsentry-ce/core/features/plugins'

function createOAuthPluginRuntime(input: {
  pluginId: string
  sourceType: 'github' | 'posthog'
  oauth?: {
    envClientIdName: string
    envClientSecretName: string
    publicClient: boolean
  }
  refreshResult?: JsonObject
}) {
  const descriptor: DesktopPluginDescriptor = {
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
      {
        id: 'refresh_token',
        title: 'Refresh token',
        description: 'Refresh OAuth token',
        riskLevel: 'read',
        fields: [],
      },
    ],
  }
  const received: DesktopPluginExecutionRequest[] = []
  const runtime = new (class TestPluginRuntimeService extends DesktopPluginRuntimeService {
    listPlugins() {
      return [descriptor]
    }

    getPlugin(pluginId: string) {
      if (pluginId === input.pluginId) {
        return descriptor
      }

      return null
    }

    executeAction(request: DesktopPluginExecutionRequest): Promise<DesktopPluginExecutionResult> {
      received.push(request)
      return Promise.resolve({
        pluginId: input.pluginId,
        actionId: 'refresh_token',
        ok: true,
        status: 200,
        summary: 'Refreshed token',
        data: input.refreshResult ?? {},
      })
    }
  })()

  return { runtime, received }
}

function expiredSource(overrides: Partial<DesktopOAuthSource>): DesktopOAuthSource {
  return {
    id: 'source-1',
    name: 'Production PostHog',
    sourceType: 'posthog',
    accessTokenRef: 'stale-access-token',
    refreshTokenRef: 'stored-refresh-token',
    expiresAt: new Date(Date.now() - 5 * 60_000).toISOString(),
    grantedScopes: ['project:read'],
    configuration: {},
    ...overrides,
  }
}

function storeOf(source: DesktopOAuthSource) {
  return {
    update: (changes: Partial<DesktopOAuthSource>) => Promise.resolve(Object.assign(source, changes)),
  }
}

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('refreshSourceAccessToken', () => {
  it('uses stored OAuth tokens directly before deciding whether to refresh', async () => {
    const source = expiredSource({
      accessTokenRef: 'stored-access-token',
      expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
    })

    await expect(
      refreshSourceAccessToken({ source, sourcesRepository: storeOf(source) }),
    ).resolves.toBe('stored-access-token')
  })

  it('refreshes index-installed plugin sources from plugin OAuth metadata', async () => {
    const { runtime, received } = createOAuthPluginRuntime({
      pluginId: 'github',
      sourceType: 'github',
      oauth: {
        envClientIdName: 'GITHUB_OAUTH_CLIENT_ID',
        envClientSecretName: 'GITHUB_OAUTH_CLIENT_SECRET',
        publicClient: false,
      },
      refreshResult: {
        accessToken: 'refreshed-github-access-token',
        refreshToken: 'refreshed-github-refresh-token',
        expiresIn: 3600,
        scope: 'repo read:org',
      },
    })
    const source = expiredSource({
      sourceType: 'github',
      grantedScopes: ['repo'],
      configuration: {
        oauthClientId: 'client-id',
        oauthClientSecret: 'client-secret',
      },
      additionalMetadata: { pluginId: 'github' },
    })

    await expect(
      refreshSourceAccessToken({ source, sourcesRepository: storeOf(source), pluginRuntime: runtime }),
    ).resolves.toBe('refreshed-github-access-token')

    expect(received).toEqual([
      {
        pluginId: 'github',
        actionId: 'refresh_token',
        auth: {},
        input: {
          clientId: 'client-id',
          clientSecret: 'client-secret',
          refreshToken: 'stored-refresh-token',
        },
      },
    ])
    expect(source).toMatchObject({
      accessTokenRef: 'refreshed-github-access-token',
      refreshTokenRef: 'refreshed-github-refresh-token',
      grantedScopes: ['repo', 'read:org'],
    })
  })

  it('refreshes with the client secret from the credentials store and keeps it there', async () => {
    const { runtime, received } = createOAuthPluginRuntime({
      pluginId: 'posthog',
      sourceType: 'posthog',
      oauth: { envClientIdName: 'POSTHOG_CLIENT_ID', envClientSecretName: 'POSTHOG_CLIENT_SECRET', publicClient: false },
      refreshResult: { accessToken: 'new-access', refreshToken: 'new-refresh' },
    })
    const source = expiredSource({ configuration: { oauthClientId: 'client-id' }, additionalMetadata: { pluginId: 'posthog' } })
    let stored: ErrorSourceCredentials = { accessToken: 'stale', refreshToken: 'stored-refresh-token', clientSecret: 'own-app-secret' }
    const credentialsStore: ErrorSourceCredentialsStore = {
      get: () => Promise.resolve(stored),
      set: (_id, next) => { stored = next; return Promise.resolve() },
      clear: () => Promise.resolve(),
    }

    await refreshSourceAccessToken({ source, sourcesRepository: storeOf(source), pluginRuntime: runtime, credentialsStore })

    expect(received[0]?.input).toMatchObject({ clientSecret: 'own-app-secret' })
    expect(stored).toEqual({ accessToken: 'new-access', refreshToken: 'new-refresh', clientSecret: 'own-app-secret' })
  })

  it('keeps what the user changed before or while the provider answers', async () => {
    const { runtime, received } = createOAuthPluginRuntime({
      pluginId: 'posthog',
      sourceType: 'posthog',
      oauth: { envClientIdName: 'POSTHOG_CLIENT_ID', envClientSecretName: 'POSTHOG_CLIENT_SECRET', publicClient: false },
      refreshResult: { accessToken: 'new-access', refreshToken: 'new-refresh' },
    })
    const login = { accessToken: 'stale', refreshToken: 'stored-refresh-token', clientSecret: 'old-secret' }
    const refreshWhileUserSaves = async (saved: ErrorSourceCredentials, when: 'before' | 'during' = 'during') => {
      const source = expiredSource({ configuration: { oauthClientId: 'client-id' }, additionalMetadata: { pluginId: 'posthog' } })
      let stored: ErrorSourceCredentials = when === 'before' ? saved : login
      const credentialsStore: ErrorSourceCredentialsStore = {
        get: () => Promise.resolve(stored),
        set: (_id, next) => { stored = next; return Promise.resolve() },
        clear: () => Promise.resolve(),
      }
      const execute = runtime.executeAction.bind(runtime)
      vi.spyOn(runtime, 'executeAction').mockImplementation((request) => { stored = saved; return execute(request) })
      const token = await refreshSourceAccessToken({ source, sourcesRepository: storeOf(source), pluginRuntime: runtime, credentialsStore })
        .catch((error: unknown) => String(error))
      vi.restoreAllMocks()
      return { stored, token }
    }

    expect(await refreshWhileUserSaves({ ...login, clientSecret: 'rotated-secret' }))
      .toEqual({ stored: { accessToken: 'new-access', refreshToken: 'new-refresh', clientSecret: 'rotated-secret' }, token: 'new-access' })
    const reconnected = { accessToken: 'reconnected', refreshToken: null }
    const deleted = { accessToken: null, refreshToken: null }
    const failed: unknown = expect.stringContaining('changed or removed')
    expect(await refreshWhileUserSaves(reconnected)).toEqual({ stored: reconnected, token: 'reconnected' })
    expect(await refreshWhileUserSaves(deleted)).toEqual({ stored: deleted, token: failed })
    expect(await refreshWhileUserSaves(reconnected, 'before')).toEqual({ stored: reconnected, token: 'reconnected' })
    expect(await refreshWhileUserSaves(deleted, 'before')).toEqual({ stored: deleted, token: failed })
    // A login that changed before the refresh started never reaches the provider.
    expect(received).toHaveLength(3)
  })

  it('does not fall back to host-owned OAuth refresh config', async () => {
    const { runtime, received } = createOAuthPluginRuntime({
      pluginId: 'posthog',
      sourceType: 'posthog',
    })
    const source = expiredSource({
      configuration: { oauthClientId: 'client-id' },
      additionalMetadata: { pluginId: 'posthog' },
    })

    await expect(
      refreshSourceAccessToken({ source, sourcesRepository: storeOf(source), pluginRuntime: runtime }),
    ).rejects.toThrow('OAuth refresh is not configured for source type: posthog')

    expect(received).toEqual([])
  })

  it('uses plugin-specific OAuth refresh env names for vendor PostHog sources', async () => {
    vi.stubEnv('VENDOR_POSTHOG_OAUTH_CLIENT_ID', 'vendor-client-id')
    vi.stubEnv('VENDOR_POSTHOG_OAUTH_CLIENT_SECRET', 'vendor-client-secret')

    const { runtime, received } = createOAuthPluginRuntime({
      pluginId: 'vendor-posthog',
      sourceType: 'posthog',
      oauth: {
        envClientIdName: 'VENDOR_POSTHOG_OAUTH_CLIENT_ID',
        envClientSecretName: 'VENDOR_POSTHOG_OAUTH_CLIENT_SECRET',
        publicClient: false,
      },
      refreshResult: {
        accessToken: 'refreshed-access-token',
        refreshToken: 'refreshed-refresh-token',
        expiresIn: 3600,
        scope: 'projects:read vendor:events',
      },
    })
    const source = expiredSource({
      accessTokenRef: '',
      refreshTokenRef: 'refresh-token-1',
      grantedScopes: ['projects:read'],
      additionalMetadata: { pluginId: 'vendor-posthog' },
    })

    await expect(
      refreshSourceAccessToken({ source, sourcesRepository: storeOf(source), pluginRuntime: runtime }),
    ).resolves.toBe('refreshed-access-token')

    expect(received).toMatchObject([
      {
        input: {
          clientId: 'vendor-client-id',
          clientSecret: 'vendor-client-secret',
          refreshToken: 'refresh-token-1',
        },
      },
    ])
    expect(source).toMatchObject({
      accessTokenRef: 'refreshed-access-token',
      refreshTokenRef: 'refreshed-refresh-token',
      grantedScopes: ['projects:read', 'vendor:events'],
    })
  })
})
