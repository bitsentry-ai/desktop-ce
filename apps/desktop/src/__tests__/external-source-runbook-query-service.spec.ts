import { jsonObjectSchema, type JsonInputObject } from "@bitsentry-ce/core/shared/json";
import { describe, expect, it, vi } from 'vitest'

import { ExternalSourceRunbookQueryService } from '@bitsentry-ce/core/features/error-sources'
import type { ErrorSource } from '@bitsentry-ce/core/features/error-sources/desktop-error-sources.types'
import {
  DesktopPluginRuntimeService,
  type DesktopPluginDataSourceRecord,
  type DesktopPluginDescriptor,
  type DesktopPluginExecutionRequest,
  type DesktopPluginExecutionResult,
} from '@bitsentry-ce/core/features/plugins'

function makeWazuhSource(overrides: Partial<ErrorSource> = {}): ErrorSource {
  return {
    id: 'source-wazuh',
    sourceType: 'wazuh',
    name: 'Wazuh',
    accessTokenRef: 'wazuh-secret',
    refreshTokenRef: null,
    expiresAt: null,
    grantedScopes: [],
    configuration: {
      baseUrl: 'https://wazuh.example.com:9200',
      indexPatterns: ['wazuh-alerts-*', 'wazuh-archives-*'],
    },
    logLevelThreshold: 'error',
    additionalMetadata: null,
    syncEnabled: true,
    autoDiagnosisEnabled: false,
    lastSyncAt: null,
    lastSyncStatus: null,
    lastSyncError: null,
    createdAt: '2026-06-01T00:00:00.000Z',
    updatedAt: '2026-06-01T00:00:00.000Z',
    ...overrides,
  }
}

function makeSentrySource(overrides: Partial<ErrorSource> = {}): ErrorSource {
  return {
    id: 'source-sentry',
    sourceType: 'sentry',
    name: 'Sentry',
    accessTokenRef: 'sentry-secret',
    refreshTokenRef: null,
    expiresAt: null,
    grantedScopes: [],
    configuration: {
      orgSlug: 'bitsentry',
      projectIds: ['101', '102'],
    },
    logLevelThreshold: 'error',
    additionalMetadata: null,
    syncEnabled: true,
    autoDiagnosisEnabled: false,
    lastSyncAt: null,
    lastSyncStatus: null,
    lastSyncError: null,
    createdAt: '2026-06-01T00:00:00.000Z',
    updatedAt: '2026-06-01T00:00:00.000Z',
    ...overrides,
  }
}

function createProviderAction(
  id: string,
): DesktopPluginDescriptor['actions'][number] {
  return {
    id,
    title: id,
    description: `${id} action.`,
    riskLevel: 'read',
    fields: [],
  }
}

function createWazuhDescriptor(): DesktopPluginDescriptor {
  return {
    id: 'wazuh',
    name: 'Wazuh',
    version: '1.0.0',
    description: 'Wazuh code plugin.',
    type: "data_source",
    metadata: {
      dataSource: {
        sourceType: 'wazuh',
        setupFields: [
          {
            key: 'indexUrl',
            label: 'Wazuh index URL',
            required: true,
            control: 'text',
          },
          {
            key: 'indexPassword',
            label: 'Wazuh index password',
            required: true,
            control: 'password',
          },
          {
            key: 'indexPatterns',
            label: 'Index patterns',
            required: false,
            control: 'multiline_list',
          },
        ],
      },
    },
    auth: {
      fields: [],
    },
    actions: [
      createProviderAction('query_issues'),
      createProviderAction('search_alerts'),
    ],
  }
}

function createSentryDescriptor(): DesktopPluginDescriptor {
  return {
    id: 'sentry',
    name: 'Sentry',
    version: '1.0.0',
    description: 'Sentry code plugin.',
    type: "data_source",
    metadata: {
      dataSource: {
        sourceType: 'sentry',
        setupFields: [
          {
            key: 'authToken',
            label: 'Sentry auth token',
            required: true,
            control: 'password',
          },
          {
            key: 'orgSlug',
            label: 'Organization slug',
            required: true,
            control: 'text',
          },
          {
            key: 'projectSlugs',
            label: 'Project slugs',
            required: false,
            control: 'multiline_list',
          },
        ],
      },
    },
    auth: {
      fields: [],
    },
    actions: [createProviderAction('query_issues')],
  }
}

class TestPluginRuntimeService extends DesktopPluginRuntimeService {
  readonly executeActionMock = vi.fn<
    (input: DesktopPluginExecutionRequest) => Promise<DesktopPluginExecutionResult>
  >()

  constructor(private readonly descriptors: DesktopPluginDescriptor[]) {
    super()
  }

  override getPlugin(pluginId: string): DesktopPluginDescriptor | null {
    return this.descriptors.find((plugin) => plugin.id === pluginId) ?? null
  }

  override buildErrorSourceAuth(input: {
    pluginId: string
    source: DesktopPluginDataSourceRecord
  }): Promise<JsonInputObject> {
    if (input.pluginId === 'sentry') {
      return Promise.resolve(buildSentryAuth(input.source))
    }
    if (input.pluginId === 'wazuh') {
      return Promise.resolve(buildWazuhAuth(input.source))
    }

    return super.buildErrorSourceAuth(input)
  }

  override executeAction(
    input: DesktopPluginExecutionRequest,
  ): Promise<DesktopPluginExecutionResult> {
    return this.executeActionMock(input)
  }
}

function readString(value: unknown): string {
  if (typeof value !== 'string') {
    return ''
  }

  return value.trim()
}

function buildSentryAuth(
  source: DesktopPluginDataSourceRecord,
) {
  const auth = { ...jsonObjectSchema.parse(source.configuration) }
  const accessToken = readString(source.accessTokenRef)
  if (accessToken.length > 0) {
    auth.accessToken = accessToken
  }

  return auth
}

function buildWazuhAuth(
  source: DesktopPluginDataSourceRecord,
) {
  const auth = { ...jsonObjectSchema.parse(source.configuration) }
  const baseUrl = readString(jsonObjectSchema.parse(source.configuration).baseUrl)
  if (baseUrl.length > 0) {
    auth.indexUrl = baseUrl
  }
  const indexPassword = readString(source.accessTokenRef)
  if (indexPassword.length > 0) {
    auth.indexPassword = indexPassword
  }

  return auth
}

describe('ExternalSourceRunbookQueryService code plugin queries', () => {
  it('routes Sentry runbook queries through the executable plugin action', async () => {
    const source = makeSentrySource({
      configuration: {
        orgSlug: 'bitsentry',
        projectIds: ['101', '102'],
        projectSlugs: ['frontend', 'api'],
      },
    })
    const sourcesRepository = {
      findById: vi.fn().mockResolvedValue(source),
      update: vi.fn(),
    }
    const pluginRuntime = new TestPluginRuntimeService([createSentryDescriptor()])
    pluginRuntime.executeActionMock.mockResolvedValue({
      pluginId: 'sentry',
      actionId: 'query_issues',
      ok: true,
      status: 200,
      summary: 'Fetched 1 Sentry issue.',
      data: {
        issues: [{ id: 'ISSUE-1', title: 'API is unhappy' }],
        hasMore: false,
      },
    })

    const service = new ExternalSourceRunbookQueryService(
      sourcesRepository,
      { defaultLimit: 3 },
      pluginRuntime,
    )

    await expect(
      service.execute({
        sourceId: source.id,
        query: 'is:unresolved',
      }),
    ).resolves.toContain('API is unhappy')

    const firstPluginCall = pluginRuntime.executeActionMock.mock.calls[0]
    if (firstPluginCall === undefined) {
      throw new Error('Expected Sentry runbook query to execute a plugin action')
    }
    const [pluginRequest] = firstPluginCall
    expect(pluginRequest.auth).toMatchObject({
      accessToken: 'sentry-secret',
      orgSlug: 'bitsentry',
    })
    expect(pluginRequest).toMatchObject({
      pluginId: 'sentry',
      actionId: 'query_issues',
      input: {
        query: 'is:unresolved',
        limit: 3,
        sourceId: source.id,
        sourceName: source.name,
        sourceType: 'sentry',
        orgSlug: 'bitsentry',
        projectIds: ['101', '102'],
        projectSlugs: ['frontend', 'api'],
      },
    })
  })

  it('fails Sentry runbook queries when plugin issue queries return ok false', async () => {
    const source = makeSentrySource()
    const sourcesRepository = {
      findById: vi.fn().mockResolvedValue(source),
      update: vi.fn(),
    }
    const pluginRuntime = new TestPluginRuntimeService([createSentryDescriptor()])
    pluginRuntime.executeActionMock.mockResolvedValue({
      pluginId: 'sentry',
      actionId: 'query_issues',
      ok: false,
      status: 500,
      summary: 'Sentry provider returned HTTP 500.',
      data: {
        issues: [],
        hasMore: false,
      },
    })

    const service = new ExternalSourceRunbookQueryService(
      sourcesRepository,
      { defaultLimit: 3 },
      pluginRuntime,
    )

    await expect(
      service.execute({
        sourceId: source.id,
        query: 'is:unresolved',
      }),
    ).rejects.toThrow(
      'Plugin "sentry" failed to query issues for external source "Sentry": Sentry provider returned HTTP 500.',
    )
  })

  it('routes Wazuh runbook queries through the executable plugin action', async () => {
    const source = makeWazuhSource()
    const sourcesRepository = {
      findById: vi.fn().mockResolvedValue(source),
      update: vi.fn(),
    }
    const pluginRuntime = new TestPluginRuntimeService([createWazuhDescriptor()])
    pluginRuntime.executeActionMock.mockResolvedValue({
      pluginId: 'wazuh',
      actionId: 'query_issues',
      ok: true,
      status: 200,
      summary: 'Fetched 1 Wazuh issue.',
      data: {
        output: 'Wazuh plugin output',
        issues: [{ id: 'alert-1', title: 'sshd brute force attempt' }],
        hasMore: false,
      },
    })

    const service = new ExternalSourceRunbookQueryService(
      sourcesRepository,
      { defaultLimit: 2 },
      pluginRuntime,
    )

    await expect(
      service.execute({
        sourceId: source.id,
        query: 'rule.level:>=10',
      }),
    ).resolves.toBe('Wazuh plugin output')

    const firstPluginCall = pluginRuntime.executeActionMock.mock.calls[0]
    if (firstPluginCall === undefined) {
      throw new Error('Expected Wazuh runbook query to execute a plugin action')
    }
    const [pluginRequest] = firstPluginCall
    expect(pluginRequest.auth).toMatchObject({
      baseUrl: 'https://wazuh.example.com:9200',
      indexUrl: 'https://wazuh.example.com:9200',
      indexPassword: 'wazuh-secret',
      indexPatterns: ['wazuh-alerts-*', 'wazuh-archives-*'],
    })
    expect(pluginRequest).toMatchObject({
      pluginId: 'wazuh',
      actionId: 'query_issues',
      input: {
        query: 'rule.level:>=10',
        limit: 2,
        sourceId: source.id,
        sourceName: source.name,
        sourceType: 'wazuh',
        indexPattern: 'wazuh-alerts-*,wazuh-archives-*',
      },
    })
  })

  it('routes custom error-source families through declared plugin query actions', async () => {
    const output = [
      'Source: Production Bugsnag (bugsnag)',
      'Query: timeout',
      'Results: 1',
      '1. Database timeout - #err-1 - project=checkout-api',
    ].join('\n')
    const source: ErrorSource = {
      ...makeSentrySource(),
      id: 'source-bugsnag',
      sourceType: 'bugsnag',
      name: 'Production Bugsnag',
      accessTokenRef: 'bugsnag-token',
      configuration: { baseUrl: 'https://bugsnag.example.com', projectIds: ['checkout-api'] },
      additionalMetadata: { pluginId: 'bugsnag-query' },
    }
    const pluginRuntime = new TestPluginRuntimeService([{
      id: 'bugsnag-query',
      name: 'bugsnag-query',
      version: '1.0.0',
      description: 'Plugin query fixture',
      type: 'data_source',
      metadata: { dataSource: { sourceType: 'bugsnag', setupFields: [] } },
      auth: { fields: [] },
      actions: [createProviderAction('query_issues')],
    }])
    pluginRuntime.executeActionMock.mockResolvedValue({
      pluginId: 'bugsnag-query',
      actionId: 'query_issues',
      ok: true,
      status: 200,
      summary: 'Fetched 1 Bugsnag issue.',
      data: { output },
    })
    const service = new ExternalSourceRunbookQueryService(
      {
        findById: (id) => Promise.resolve(id === source.id ? source : null),
        update: () => {
          throw new Error('update should not be called for custom plugin queries')
        },
      },
      undefined,
      pluginRuntime,
    )

    await expect(service.execute({ sourceId: source.id, query: 'timeout' })).resolves.toBe(output)
    expect(pluginRuntime.executeActionMock).toHaveBeenCalledWith({
      pluginId: 'bugsnag-query',
      actionId: 'query_issues',
      auth: expect.objectContaining({ baseUrl: 'https://bugsnag.example.com', accessToken: 'bugsnag-token' }),
      input: {
        query: 'timeout',
        projectIds: ['checkout-api'],
        limit: 20,
        sourceId: 'source-bugsnag',
        sourceName: 'Production Bugsnag',
        sourceType: 'bugsnag',
      },
    })
  })
})
