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

describe('ExternalSourceRunbookQueryService code plugin queries', () => {
  it('answers Sentry runbook queries with the issues the plugin found', async () => {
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
})
