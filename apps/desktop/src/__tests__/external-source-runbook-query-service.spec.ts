import { jsonObjectSchema, type JsonInputObject } from "@bitsentry-ce/core/shared/json";
import { describe, expect, it, vi } from 'vitest'

import { ExternalSourceRunbookQueryService } from '@bitsentry-ce/core/features/error-sources'
import {
  DesktopConnectorRuntimeService,
  type DesktopConnectorDataSourceRecord,
  type DesktopConnectorDescriptor,
  type DesktopConnectorExecutionRequest,
  type DesktopConnectorExecutionResult,
} from '@bitsentry-ce/core/features/connectors'
import { createProviderAction, makeSource } from './helpers/errorSourceFixtures'

function createSentryDescriptor(): DesktopConnectorDescriptor {
  return {
    id: 'sentry',
    name: 'Sentry',
    version: '1.0.0',
    description: 'Sentry code connector.',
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

class TestConnectorRuntimeService extends DesktopConnectorRuntimeService {
  readonly executeActionMock = vi.fn<
    (input: DesktopConnectorExecutionRequest) => Promise<DesktopConnectorExecutionResult>
  >()

  constructor(private readonly descriptors: DesktopConnectorDescriptor[]) {
    super()
  }

  override getConnector(connectorId: string): DesktopConnectorDescriptor | null {
    return this.descriptors.find((connector) => connector.id === connectorId) ?? null
  }

  override buildErrorSourceAuth(input: {
    connectorId: string
    source: DesktopConnectorDataSourceRecord
  }): Promise<JsonInputObject> {
    if (input.connectorId === 'sentry') {
      return Promise.resolve(buildSentryAuth(input.source))
    }

    return super.buildErrorSourceAuth(input)
  }

  override executeAction(
    input: DesktopConnectorExecutionRequest,
  ): Promise<DesktopConnectorExecutionResult> {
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
  source: DesktopConnectorDataSourceRecord,
) {
  const auth = { ...jsonObjectSchema.parse(source.configuration) }
  const accessToken = readString(source.accessTokenRef)
  if (accessToken.length > 0) {
    auth.accessToken = accessToken
  }

  return auth
}

describe('ExternalSourceRunbookQueryService code connector queries', () => {
  it('answers Sentry runbook queries with the issues the connector found', async () => {
    const source = makeSource({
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
    const connectorRuntime = new TestConnectorRuntimeService([createSentryDescriptor()])
    connectorRuntime.executeActionMock.mockResolvedValue({
      connectorId: 'sentry',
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
      connectorRuntime,
    )

    await expect(
      service.execute({
        sourceId: source.id,
        query: 'is:unresolved',
      }),
    ).resolves.toContain('API is unhappy')
  })

  it('fails Sentry runbook queries when connector issue queries return ok false', async () => {
    const source = makeSource({ name: 'Sentry' })
    const sourcesRepository = {
      findById: vi.fn().mockResolvedValue(source),
      update: vi.fn(),
    }
    const connectorRuntime = new TestConnectorRuntimeService([createSentryDescriptor()])
    connectorRuntime.executeActionMock.mockResolvedValue({
      connectorId: 'sentry',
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
      connectorRuntime,
    )

    await expect(
      service.execute({
        sourceId: source.id,
        query: 'is:unresolved',
      }),
    ).rejects.toThrow(
      'Connector "sentry" failed to query issues for external source "Sentry": Sentry provider returned HTTP 500.',
    )
  })
})
