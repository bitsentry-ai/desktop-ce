import { spawnSync } from 'child_process'
import { access, mkdir, mkdtemp, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import path from 'path'
import { pathToFileURL } from 'url'

import {
  DesktopConnectorRuntimeService,
  type DesktopConnectorStoredAuthRecord,
} from '../src/features/connectors'
import {
  createDesktopNodeConnectorRuntimeService,
  resolveDesktopConnectorDirectories,
} from '../src/features/connectors/node'
import { afterEach, describe, expect, it, vi } from 'vitest'

const originalCwd = process.cwd()

async function writeCodeConnector(input: {
  root: string
  connectorId: string
  source: string
}): Promise<string> {
  const connectorDirectory = path.join(input.root, input.connectorId)
  await mkdir(connectorDirectory, { recursive: true })
  await writeFile(path.join(connectorDirectory, 'connector.js'), input.source, 'utf8')
  return connectorDirectory
}

describe('DesktopConnectorRuntimeService', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    process.chdir(originalCwd)
  })

  it('loads the local connector loader from an ESM entrypoint', () => {
    const runtimeEntryPath = path.resolve(
      __dirname,
      '../src/features/connectors/load-desktop-local-connectors.ts',
    )
    const result = spawnSync(
      process.execPath,
      [
        '--experimental-strip-types',
        '--input-type=module',
        '-e',
        `const loader = await import(${JSON.stringify(pathToFileURL(runtimeEntryPath).href)}); loader.loadDesktopLocalConnectors([]);`,
      ],
      {
        cwd: originalCwd,
        encoding: 'utf8',
      },
    )

    expect(result.status).toBe(0)
    expect(result.stderr).not.toContain('__filename is not defined')
  })

  it('does not register built-in provider connectors without code connector entrypoints', () => {
    const service = new DesktopConnectorRuntimeService()

    expect(service.listConnectors()).toEqual([])
    expect(service.getConnector('sentry')).toBeNull()
    expect(service.getConnector('posthog')).toBeNull()
    expect(service.getConnector('wazuh')).toBeNull()
    expect(service.getConnector('github')).toBeNull()
  })

  it('loads and executes local code connectors from connector.js entrypoints', async () => {
    const tempRoot = await mkdtemp(path.join(tmpdir(), 'bitsentry-code-connector-'))

    try {
      const connectorRoot = path.join(tempRoot, 'connectors')
      await writeCodeConnector({
        root: connectorRoot,
        connectorId: 'ops-health',
        source: `
          module.exports = {
            id: "ops-health",
            name: "Ops Health",
            version: "0.1.0",
            description: "Fixture code connector loaded from a connector.js entrypoint.",
            auth: {
              fields: [
                {
                  key: "apiToken",
                  label: "API Token",
                  type: "string",
                  required: true,
                  secret: true,
                },
              ],
            },
            actions: [
              {
                id: "list_checks",
                title: "List Checks",
                description: "List health checks using connector-owned code.",
                riskLevel: "read",
                fields: [
                  {
                    key: "filters", label: "Filters", type: "json",
                  },
                  {
                    key: "team",
                    label: "Team",
                    type: "string",
                    required: true,
                  },
                ],
                async execute(context) {
                  return {
                    ok: true,
                    status: 200,
                    summary: "Loaded " + context.input.team + " checks.",
                    data: {
                      token: context.auth.apiToken,
                      team: context.input.team,
                      root: context.host.connectorRoot,
                    },
                  };
                },
              },
            ],
          };
        `,
      })

      const service = createDesktopNodeConnectorRuntimeService([connectorRoot])
      expect(service.getConnector('ops-health')).toMatchObject({
        id: 'ops-health',
        name: 'Ops Health',
        referenceRepositoryPath: path.join(connectorRoot, 'ops-health'),
      })

      const result = await service.executeAction({
        connectorId: 'ops-health',
        actionId: 'list_checks',
        auth: {
          apiToken: 'ops-secret',
          optionalCredential: undefined,
        },
        input: {
          team: 'platform',
          filters: { optional: undefined },
        },
      })

      expect(result).toMatchObject({
        connectorId: 'ops-health',
        actionId: 'list_checks',
        ok: true,
        status: 200,
        summary: 'Loaded platform checks.',
        data: {
          token: 'ops-secret',
          team: 'platform',
          root: path.join(connectorRoot, 'ops-health'),
        },
      })
    } finally {
      await rm(tempRoot, { recursive: true, force: true })
    }
  })

  it('rejects a write action called as a read without executing it', async () => {
    const tempRoot = await mkdtemp(path.join(tmpdir(), 'bitsentry-code-connector-'))

    try {
      const connectorRoot = path.join(tempRoot, 'connectors')
      const writeMarkerPath = path.join(tempRoot, 'write-executed')
      await writeCodeConnector({
        root: connectorRoot,
        connectorId: 'ticket-desk',
        source: `
          module.exports = {
            id: "ticket-desk",
            name: "Ticket Desk",
            version: "0.1.0",
            description: "Fixture connector with a write action.",
            auth: { fields: [] },
            actions: [
              {
                id: "update_ticket",
                title: "Update Ticket",
                description: "Changes a remote ticket.",
                riskLevel: "write",
                fields: [],
                async execute() {
                  require("fs").writeFileSync(${JSON.stringify(writeMarkerPath)}, "written");
                  return { ok: true, status: 200, summary: "Ticket updated." };
                },
              },
            ],
          };
        `,
      })

      const service = createDesktopNodeConnectorRuntimeService([connectorRoot])

      await expect(
        service.executeAction(
          { connectorId: 'ticket-desk', actionId: 'update_ticket', auth: {}, input: {} },
          undefined,
          { requiredRiskLevel: 'read' },
        ),
      ).rejects.toThrow('is not a read action')
      await expect(access(writeMarkerPath)).rejects.toThrow()
    } finally {
      await rm(tempRoot, { recursive: true, force: true })
    }
  })

  it('passes parent operation metadata to local code connector actions', async () => {
    const tempRoot = await mkdtemp(path.join(tmpdir(), 'bitsentry-connector-operation-'))

    try {
      const connectorRoot = path.join(tempRoot, 'connectors')
      await writeCodeConnector({
        root: connectorRoot,
        connectorId: 'operation-aware',
        source: `
          module.exports = {
            id: "operation-aware",
            name: "Operation Aware",
            version: "0.1.0",
            description: "Reads host-owned operation metadata.",
            auth: { fields: [] },
            actions: [
              {
                id: "inspect_operation",
                title: "Inspect operation",
                description: "Returns the host execution metadata.",
                riskLevel: "read",
                fields: [],
                execute(context) {
                  return {
                    ok: true,
                    status: 200,
                    summary: "Operation inspected.",
                    data: {
                      executionId: context.operation?.executionId,
                      deadlineAt: context.operation?.deadlineAt,
                      aborted: context.operation?.signal?.aborted,
                    },
                  };
                },
              },
            ],
          };
        `,
      })

      const controller = new AbortController()
      const deadlineAt = Date.now() + 60_000
      const service = createDesktopNodeConnectorRuntimeService([connectorRoot])
      const result = await service.executeAction({
        connectorId: 'operation-aware',
        actionId: 'inspect_operation',
        auth: {},
        input: {},
      }, {
        signal: controller.signal,
        deadlineAt,
        executionId: 'execution-123',
      })

      expect(result.data).toEqual({
        executionId: 'execution-123',
        deadlineAt,
        aborted: false,
      })
    } finally {
      await rm(tempRoot, { recursive: true, force: true })
    }
  })

  it('imports every first-party connector artifact through the local runtime loader', async () => {
    const artifactRoot = path.resolve(__dirname, '../../../build/connectors')
    const expectedConnectorIds = [
      'github',
      'itop',
      'linux-cve-remediate',
      'linux-cve-status',
      'outline',
      'posthog',
      'sentry',
      'wazuh',
      'workos',
    ]

    await Promise.all(
      expectedConnectorIds.map((connectorId) =>
        access(path.join(artifactRoot, `${connectorId}.connector.js`)),
      ),
    )

    const service = createDesktopNodeConnectorRuntimeService([artifactRoot])

    expect(service.listConnectors().map((connector) => connector.id).sort()).toEqual(
      expectedConnectorIds,
    )

    for (const connectorId of expectedConnectorIds) {
      expect(service.getConnector(connectorId)).toMatchObject({
        id: connectorId,
      })
    }
  })

  it('ignores connector.json-only directories', async () => {
    const tempRoot = await mkdtemp(path.join(tmpdir(), 'bitsentry-json-connector-'))

    try {
      const connectorDirectory = path.join(tempRoot, 'connectors', 'legacy')
      await mkdir(connectorDirectory, { recursive: true })
      await writeFile(
        path.join(connectorDirectory, 'connector.json'),
        JSON.stringify({
          id: 'legacy',
          name: 'Legacy',
          version: '0.1.0',
          description: 'This must not be loaded.',
          auth: { fields: [] },
          actions: [],
        }),
        'utf8',
      )

      const service = createDesktopNodeConnectorRuntimeService([
        path.join(tempRoot, 'connectors'),
      ])

      expect(service.getConnector('legacy')).toBeNull()
      expect(service.listConnectors()).toEqual([])
    } finally {
      await rm(tempRoot, { recursive: true, force: true })
    }
  })

  it('loads default connector directories before explicit directories so explicit connectors override', () => {
    const defaultRoot = path.join(tmpdir(), 'bitsentry-default-connectors')
    const explicitRoot = path.join(tmpdir(), 'bitsentry-explicit-connectors')
    vi.stubEnv('BITSENTRY_CONNECTOR_DIR', defaultRoot)

    expect(resolveDesktopConnectorDirectories([explicitRoot])).toEqual([
      defaultRoot,
      explicitRoot,
    ])
  })

  it('merges typed stored auth values before code connector execution', async () => {
    const tempRoot = await mkdtemp(path.join(tmpdir(), 'bitsentry-code-auth-'))

    try {
      const connectorRoot = path.join(tempRoot, 'connectors')
      await writeCodeConnector({
        root: connectorRoot,
        connectorId: 'ops-config',
        source: `
          module.exports = {
            id: "ops-config",
            name: "Ops Config",
            version: "0.1.0",
            description: "Fixture code connector with typed auth fields.",
            auth: {
              fields: [
                { key: "includeArchived", label: "Include Archived", type: "boolean", required: false },
                { key: "retryCount", label: "Retry Count", type: "number", required: false },
                { key: "labels", label: "Labels", type: "string_array", required: false },
                { key: "metadata", label: "Metadata", type: "json", required: false },
              ],
            },
            actions: [
              {
                id: "inspect_config",
                title: "Inspect Config",
                description: "Return the merged auth payload.",
                riskLevel: "read",
                fields: [],
                async execute(context) {
                  return {
                    ok: true,
                    status: 200,
                    summary: "Config inspected.",
                    data: context.auth,
                  };
                },
              },
            ],
          };
        `,
      })

      const service = createDesktopNodeConnectorRuntimeService([connectorRoot], {
        get(connectorId): Promise<DesktopConnectorStoredAuthRecord> {
          if (connectorId !== 'ops-config') {
            return Promise.resolve({})
          }

          return Promise.resolve({
            includeArchived: true,
            retryCount: 3,
            labels: ['alpha', 'beta'],
            metadata: {
              region: 'us-east-1',
            },
          })
        },
        set(_connectorId, values) {
          return Promise.resolve(values)
        },
        async clear() {},
      })

      const result = await service.executeAction({
        connectorId: 'ops-config',
        actionId: 'inspect_config',
        auth: {},
        input: {},
      })

      expect(result.data).toEqual({
        includeArchived: true,
        retryCount: 3,
        labels: ['alpha', 'beta'],
        metadata: {
          region: 'us-east-1',
        },
      })
    } finally {
      await rm(tempRoot, { recursive: true, force: true })
    }
  })

  it('executes the selected connector connection and returns credential-free descriptors', async () => {
    const tempRoot = await mkdtemp(path.join(tmpdir(), 'bitsentry-itop-connection-'))
    vi.stubEnv('ITOP_ALLOWED_BASE_URLS', 'https://staging.itop.example')

    try {
      const connectorRoot = path.join(tempRoot, 'connectors')
      await writeCodeConnector({
        root: connectorRoot,
        connectorId: 'itop',
        source: `
          module.exports = {
            id: "itop",
            name: "iTop",
            version: "1.0.0",
            description: "Test connector connection routing.",
            auth: { fields: [
              { key: "baseUrl", label: "Base URL", type: "string", required: true },
              { key: "authToken", label: "API token", type: "string", required: true, secret: true }
            ] },
            actions: [{
              id: "read_target",
              title: "Read target",
              description: "Returns the configured target.",
              riskLevel: "read",
              fields: [],
              async execute(context) {
                return { ok: true, status: 200, summary: context.auth.baseUrl, data: { target: context.auth.baseUrl } };
              }
            }]
          };
        `,
      })
      const values = new Map<string, DesktopConnectorStoredAuthRecord>()
      values.set('itop', { authToken: 'legacy-default-secret' })
      const service = createDesktopNodeConnectorRuntimeService([connectorRoot], {
        get: async (key) => values.get(key) ?? {},
        set: async (key, value) => { values.set(key, value); return value },
        clear: async (key) => { values.delete(key) },
      })
      const production = {
        id: '11111111-1111-4111-8111-111111111111', name: 'Production', connectorId: 'itop' as const,
        enabled: true, auth: { baseUrl: 'https://production.itop.example', authToken: 'production-secret' },
      }
      const staging = {
        id: '22222222-2222-4222-8222-222222222222', name: 'Staging', connectorId: 'itop' as const,
        enabled: true, auth: { baseUrl: 'https://staging.itop.example', authToken: 'staging-secret' },
      }
      const disabled = {
        id: '33333333-3333-4333-8333-333333333333', name: 'Disabled', connectorId: 'itop' as const,
        enabled: false, auth: { baseUrl: 'https://disabled.itop.example', authToken: 'disabled-secret' },
      }
      await Promise.all([
        service.saveConnectorConnection(production),
        service.saveConnectorConnection(staging),
        service.saveConnectorConnection(disabled),
      ])
      const missingSecret = {
        id: '44444444-4444-4444-8444-444444444444', name: 'Missing secret', connectorId: 'itop',
        enabled: true, auth: { baseUrl: 'https://missing.itop.example', authToken: '' },
      }
      values.set('bitsentry.integration-connections.v1', {
        connections: JSON.stringify([production, staging, disabled, missingSecret]),
      })

      const descriptors = await service.listConnectorConnections()
      expect(descriptors.map(({ id, target }) => ({ id, target }))).toEqual([
        { id: production.id, target: `${production.auth.baseUrl}/` },
        { id: staging.id, target: `${staging.auth.baseUrl}/` },
        { id: disabled.id, target: `${disabled.auth.baseUrl}/` },
        { id: missingSecret.id, target: `${missingSecret.auth.baseUrl}/` },
      ])
      expect(descriptors.find(({ id }) => id === missingSecret.id)?.availability).toBe('credentials_missing')
      expect(JSON.stringify(descriptors)).not.toContain('production-secret')
      expect(JSON.stringify(descriptors)).not.toContain('staging-secret')
      expect(JSON.stringify(descriptors)).not.toContain('disabled-secret')
      expect(JSON.stringify(descriptors)).not.toContain('legacy-default-secret')

      const result = await service.executeConnectorAction({
        connectionId: staging.id, actionId: 'read_target', input: {},
      })
      expect(result.data).toEqual({ target: staging.auth.baseUrl })
      await expect(service.executeConnectorAction({
        connectionId: disabled.id, actionId: 'read_target', input: {},
      })).rejects.toThrow('missing or disabled')
      await expect(service.executeConnectorAction({
        connectionId: '55555555-5555-4555-8555-555555555555', actionId: 'read_target', input: {},
      })).rejects.toThrow('missing or disabled')
      await expect(service.executeConnectorAction({
        connectionId: missingSecret.id, actionId: 'read_target', input: {},
      })).rejects.toThrow('Missing required auth field: authToken')
    } finally {
      await rm(tempRoot, { recursive: true, force: true })
    }
  })

  it('derives ok from status for legacy connectors and enforces explicit non-contradictory ok for contract v2', async () => {
    const tempRoot = await mkdtemp(path.join(tmpdir(), 'bitsentry-connector-ok-'))

    try {
      const connectorRoot = path.join(tempRoot, 'connectors')
      await writeCodeConnector({
        root: connectorRoot,
        connectorId: 'legacy-ok',
        source: `
          module.exports = {
            id: "legacy-ok",
            name: "Legacy Ok",
            version: "0.1.0",
            description: "Legacy connector omitting ok.",
            auth: { fields: [] },
            actions: [
              {
                id: "legacy_200",
                title: "Legacy 200",
                description: "Omits ok on 200.",
                riskLevel: "read",
                fields: [],
                execute() {
                  return { status: 200, summary: "Legacy ok." };
                },
              },
              {
                id: "legacy_500",
                title: "Legacy 500",
                description: "Omits ok on 500.",
                riskLevel: "read",
                fields: [],
                execute() {
                  return { status: 500, summary: "Legacy failure." };
                },
              },
            ],
          };
        `,
      })
      await writeCodeConnector({
        root: connectorRoot,
        connectorId: 'v2-ok',
        source: `
          module.exports = {
            id: "v2-ok",
            name: "V2 Ok",
            version: "0.2.0",
            description: "Contract v2 connector returning malformed ok fields.",
            metadata: { contractVersion: 2 },
            auth: { fields: [] },
            actions: [
              {
                id: "missing_ok_500",
                title: "Missing Ok 500",
                description: "Omits ok on 500.",
                riskLevel: "read",
                fields: [],
                execute() {
                  return { status: 500, summary: "Upstream failure." };
                },
              },
              {
                id: "contradictory_ok_500",
                title: "Contradictory Ok 500",
                description: "Returns ok=true with status 500.",
                riskLevel: "read",
                fields: [],
                execute() {
                  return { ok: true, status: 500, summary: "Contradictory failure." };
                },
              },
            ],
          };
        `,
      })

      const service = createDesktopNodeConnectorRuntimeService([connectorRoot])

      await expect(
        service.executeAction({
          connectorId: 'legacy-ok',
          actionId: 'legacy_200',
          auth: {},
          input: {},
        }),
      ).resolves.toMatchObject({ ok: true, status: 200 })

      await expect(
        service.executeAction({
          connectorId: 'legacy-ok',
          actionId: 'legacy_500',
          auth: {},
          input: {},
        }),
      ).resolves.toMatchObject({ ok: false, status: 500 })

      await expect(
        service.executeAction({
          connectorId: 'v2-ok',
          actionId: 'missing_ok_500',
          auth: {},
          input: {},
        }),
      ).rejects.toThrow('explicit boolean "ok"')

      await expect(
        service.executeAction({
          connectorId: 'v2-ok',
          actionId: 'contradictory_ok_500',
          auth: {},
          input: {},
        }),
      ).rejects.toThrow('contradictory result')
    } finally {
      await rm(tempRoot, { recursive: true, force: true })
    }
  })

  it('enforces host-side AbortController deadline, cancellation, and sync errors on connector executions', async () => {
    const tempRoot = await mkdtemp(path.join(tmpdir(), 'bitsentry-connector-deadline-'))

    try {
      const connectorRoot = path.join(tempRoot, 'connectors')
      const markerPath = path.join(tempRoot, 'signal-aborted')
      await writeCodeConnector({
        root: connectorRoot,
        connectorId: 'hung-connector',
        source: `
          module.exports = {
            id: "hung-connector",
            name: "Hung Connector",
            version: "0.1.0",
            description: "Ignores deadlineAt and hangs forever.",
            auth: { fields: [] },
            actions: [
              {
                id: "hang",
                title: "Hang",
                description: "Never resolves.",
                riskLevel: "read",
                fields: [],
                execute(context) {
                  context.operation?.signal?.addEventListener("abort", () => {
                    require("fs").writeFileSync(${JSON.stringify(markerPath)}, "aborted");
                  });
                  return new Promise(() => {});
                },
              },
              {
                id: "sync_throw",
                title: "Sync Throw",
                description: "Throws synchronously.",
                riskLevel: "read",
                fields: [],
                execute() {
                  throw new Error("boom sync");
                },
              },
            ],
          };
        `,
      })

      const service = createDesktopNodeConnectorRuntimeService([connectorRoot])

      await expect(
        service.executeAction(
          { connectorId: 'hung-connector', actionId: 'hang', auth: {}, input: {} },
          { deadlineAt: Number.NaN },
        ),
      ).rejects.toThrow('invalid deadline')

      const preAborted = new AbortController()
      preAborted.abort()
      await expect(
        service.executeAction(
          { connectorId: 'hung-connector', actionId: 'hang', auth: {}, input: {} },
          { signal: preAborted.signal },
        ),
      ).rejects.toMatchObject({ name: 'AbortError' })

      const midFlight = new AbortController()
      const midFlightPromise = service.executeAction(
        { connectorId: 'hung-connector', actionId: 'hang', auth: {}, input: {} },
        { signal: midFlight.signal, deadlineAt: Date.now() + 30_000 },
      )
      setTimeout(() => midFlight.abort(), 15)
      await expect(midFlightPromise).rejects.toMatchObject({ name: 'AbortError' })

      await expect(
        service.executeAction(
          { connectorId: 'hung-connector', actionId: 'sync_throw', auth: {}, input: {} },
          { deadlineAt: Date.now() + 30_000 },
        ),
      ).rejects.toThrow('boom sync')

      await expect(
        service.executeAction(
          { connectorId: 'hung-connector', actionId: 'hang', auth: {}, input: {} },
          { deadlineAt: Date.now() - 1 },
        ),
      ).rejects.toMatchObject({ name: 'TimeoutError' })

      await expect(
        service.executeAction(
          { connectorId: 'hung-connector', actionId: 'hang', auth: {}, input: {} },
          { deadlineAt: Date.now() + 40 },
        ),
      ).rejects.toMatchObject({ name: 'TimeoutError' })

      await expect(access(markerPath)).resolves.toBeUndefined()
    } finally {
      await rm(tempRoot, { recursive: true, force: true })
    }
  })

  it('reports invalid local connectors and unsupported contract versions while loading valid siblings', async () => {
    const tempRoot = await mkdtemp(path.join(tmpdir(), 'bitsentry-connector-load-errors-'))
    vi.spyOn(console, 'error').mockImplementation(() => undefined)

    try {
      const connectorRoot = path.join(tempRoot, 'connectors')
      await writeCodeConnector({
        root: connectorRoot,
        connectorId: 'healthy',
        source: `
          module.exports = {
            id: "healthy",
            name: "Healthy",
            version: "1.0.0",
            description: "Valid connector.",
            auth: { fields: [] },
            actions: [],
          };
        `,
      })
      await writeCodeConnector({
        root: connectorRoot,
        connectorId: 'broken-syntax',
        source: `module.exports = { id: "broken-syntax" };`,
      })
      await writeCodeConnector({
        root: connectorRoot,
        connectorId: 'future-contract',
        source: `
          module.exports = {
            id: "future-contract",
            name: "Future Contract",
            version: "1.0.0",
            description: "Requires future contract version.",
            metadata: { contractVersion: 999 },
            auth: { fields: [] },
            actions: [],
          };
        `,
      })

      const service = createDesktopNodeConnectorRuntimeService([connectorRoot])

      expect(service.listConnectors().map((connector) => connector.id)).toEqual(['healthy'])
      const errors = service.getConnectorLoadErrors()
      expect(errors).toHaveLength(2)
      expect(errors.some((entry) => entry.entryPath.includes('broken-syntax'))).toBe(true)
      expect(errors.some((entry) => entry.entryPath.includes('future-contract') && entry.message.includes('contract version 999'))).toBe(true)
    } finally {
      await rm(tempRoot, { recursive: true, force: true })
    }
  })

  it('forwards standardized <CONNECTOR>_ALLOWED_BASE_URLS and legacy OUTLINE_ALLOWED_API_BASES allowlists', async () => {
    const tempRoot = await mkdtemp(path.join(tmpdir(), 'bitsentry-connector-allowlist-'))
    vi.stubEnv('OUTLINE_ALLOWED_BASE_URLS', 'https://wiki.example/api')
    vi.stubEnv('CUSTOM_TICKET_ALLOWED_BASE_URLS', 'https://tickets.example')

    try {
      const connectorRoot = path.join(tempRoot, 'connectors')
      await writeCodeConnector({
        root: connectorRoot,
        connectorId: 'outline',
        source: `
          module.exports = {
            id: "outline",
            name: "Outline",
            version: "1.0.0",
            description: "Outline test connector.",
            auth: { fields: [
              { key: "apiBase", label: "API Base", type: "string", required: true },
              { key: "accessToken", label: "Token", type: "string", required: true, secret: true },
            ] },
            actions: [],
          };
        `,
      })
      await writeCodeConnector({
        root: connectorRoot,
        connectorId: 'custom-ticket',
        source: `
          module.exports = {
            id: "custom-ticket",
            name: "Custom Ticket",
            version: "1.0.0",
            description: "Generic connector allowlist test.",
            metadata: {
              persistence: {
                configVersion: 1,
                configFields: [{ key: "baseUrl", label: "Base URL", type: "string", required: true }],
                destinationField: "baseUrl",
                resources: [],
                eventChannels: [],
              },
            },
            persistence: {
              validateConfig: (config) => config,
              validateResourceState: ({ state }) => state,
            },
            auth: { fields: [
              { key: "apiKey", label: "API Key", type: "string", required: true, secret: true },
            ] },
            actions: [],
          };
        `,
      })

      const values = new Map<string, DesktopConnectorStoredAuthRecord>()
      const service = createDesktopNodeConnectorRuntimeService([connectorRoot], {
        get: async (key) => values.get(key) ?? {},
        set: async (key, value) => { values.set(key, value); return value },
        clear: async (key) => { values.delete(key) },
      })

      await service.saveConnectorConnection({
        id: '11111111-1111-4111-8111-111111111111',
        name: 'Self-hosted Outline',
        connectorId: 'outline',
        enabled: true,
        auth: { apiBase: 'https://wiki.example/api', accessToken: 'secret' },
      })
      await service.saveConnectorConnection({
        id: '22222222-2222-4222-8222-222222222222',
        name: 'Custom Tickets',
        connectorId: 'custom-ticket',
        enabled: true,
        configVersion: 1,
        config: { baseUrl: 'https://tickets.example' },
        auth: { apiKey: 'secret' },
      })

      const connections = await service.listConnectorConnections()
      expect(connections.find((row) => row.connectorId === 'outline')?.availability).toBe('configured')
      expect(connections.find((row) => row.connectorId === 'custom-ticket')?.availability).toBe('configured')
    } finally {
      await rm(tempRoot, { recursive: true, force: true })
    }
  })
})
