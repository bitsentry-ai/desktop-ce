import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import path from 'path'

import { createDesktopNodeConnectorRuntimeService, createDesktopConnectorHandlers } from '../src/features/connectors/node'
import { afterEach, describe, expect, it } from 'vitest'

describe('code connector artifact installation', () => {
  const tempRoots: string[] = []

  afterEach(async () => {
    await Promise.all(
      tempRoots.map((tempRoot) => rm(tempRoot, { recursive: true, force: true })),
    )
    tempRoots.length = 0
  })

  async function createTempRoot(): Promise<string> {
    const tempRoot = await mkdtemp(path.join(tmpdir(), 'bitsentry-connector-artifact-'))
    tempRoots.push(tempRoot)
    return tempRoot
  }

  function connectorArtifactSource(input: {
    connectorId: string
    summary: string
  }): string {
    return `
exports.connector = {
  id: '${input.connectorId}',
  name: 'Artifact Connector',
  version: '1.0.0',
  description: 'A single-file BitSentry code connector artifact.',
  auth: { fields: [] },
  actions: [
    {
      id: 'ping',
      title: 'Ping',
      description: 'Confirms the installed artifact can execute.',
      riskLevel: 'read',
      fields: [],
      execute(context) {
        return {
          ok: true,
          status: 200,
          summary: '${input.summary}',
          data: {
            connectorId: context.connectorId,
            connectorRoot: context.host.connectorRoot,
          },
        }
      },
    },
  ],
}
`
  }

  function artifactBase64(source: string): string {
    return Buffer.from(source, 'utf-8').toString('base64')
  }

  function versionedConnectorArtifactSource(patch = ''): string {
    return `${connectorArtifactSource({
      connectorId: 'artifact-connector-test',
      summary: 'pong from versioned artifact',
    })}
exports.connector.auth.fields = [
  { key: 'apiKey', label: 'API Key', type: 'string', secret: true },
]
exports.connector.metadata = {
  persistence: {
    configVersion: 2,
    configFields: [
      { key: 'baseUrl', label: 'URL', type: 'string', required: true },
      { key: 'mapping', label: 'Mapping', type: 'json' },
    ],
    destinationField: 'baseUrl',
    resources: [{ type: 'case', stateVersion: 3, readActionId: 'ping' }],
    eventChannels: ['case.changed'],
  },
}
exports.connector.persistence = {
  validateConfig: (config) => config,
  validateResourceState: ({ state }) => state,
}
${patch}
`
  }

  const invalidPersistenceContracts = [
    ['missing handlers', 'delete exports.connector.persistence'],
    ['missing metadata', 'delete exports.connector.metadata'],
    ['invalid configuration version', 'exports.connector.metadata.persistence.configVersion = 0'],
    ['invalid resource version', 'exports.connector.metadata.persistence.resources[0].stateVersion = 0'],
    ['secret configuration fields', 'exports.connector.metadata.persistence.configFields[1].secret = true'],
    ['credential names in configuration', 'exports.connector.metadata.persistence.configFields[1].key = "apiKey"'],
    ['undeclared recovery actions', 'exports.connector.metadata.persistence.resources[0].readActionId = "missing"'],
    ['write recovery actions', 'exports.connector.actions[0].riskLevel = "write"'],
  ]

  it('installs a single-file connector artifact and reloads it for execution', async () => {
    const tempRoot = await createTempRoot()
    const installRoot = path.join(tempRoot, 'connectors')
    const service = createDesktopNodeConnectorRuntimeService([installRoot])

    const installResult = await service.installFromArtifact({
      artifactBase64: artifactBase64(connectorArtifactSource({
        connectorId: 'artifact-connector-test',
        summary: 'pong from artifact',
      })),
    })

    expect(installResult).toMatchObject({
      connectorId: 'artifact-connector-test',
      installedPath: path.join(installRoot, 'artifact-connector-test'),
      extractedEntryPath: 'connector.js',
      descriptor: {
        id: 'artifact-connector-test',
        actions: [expect.objectContaining({ id: 'ping' })],
      },
    })
    await expect(
      readdir(path.join(installRoot, 'artifact-connector-test')),
    ).resolves.toEqual(['connector.js'])

    await expect(
      service.executeAction({
        connectorId: 'artifact-connector-test',
        actionId: 'ping',
        auth: {},
        input: {},
      }),
    ).resolves.toMatchObject({
      ok: true,
      status: 200,
      summary: 'pong from artifact',
      data: {
        connectorId: 'artifact-connector-test',
        connectorRoot: path.join(installRoot, 'artifact-connector-test'),
      },
    })
  })

  it('replaces stale package-shaped files when updating from an artifact', async () => {
    const tempRoot = await createTempRoot()
    const installRoot = path.join(tempRoot, 'connectors')
    const staleConnectorRoot = path.join(installRoot, 'artifact-connector-test')
    await mkdir(path.join(staleConnectorRoot, 'dist'), { recursive: true })
    await writeFile(path.join(staleConnectorRoot, 'dist', 'helper.js'), 'exports.ok = true\n')
    await writeFile(path.join(staleConnectorRoot, 'package.json'), '{"name":"stale"}\n')

    const service = createDesktopNodeConnectorRuntimeService([installRoot])
    await service.installFromArtifact({
      artifactBase64: artifactBase64(connectorArtifactSource({
        connectorId: 'artifact-connector-test',
        summary: 'pong after update',
      })),
    })

    await expect(readdir(staleConnectorRoot)).resolves.toEqual(['connector.js'])
    await expect(
      service.executeAction({
        connectorId: 'artifact-connector-test',
        actionId: 'ping',
        auth: {},
        input: {},
      }),
    ).resolves.toMatchObject({
      summary: 'pong after update',
    })
  })

  it('installs versioned metadata and executes the connector after reopening', async () => {
    const tempRoot = await createTempRoot()
    const installRoot = path.join(tempRoot, 'connectors')
    const service = createDesktopNodeConnectorRuntimeService([installRoot])

    const installed = await service.installFromArtifact({
      artifactBase64: artifactBase64(versionedConnectorArtifactSource()),
    })
    expect(installed.descriptor.metadata).toEqual({
      persistence: {
        configVersion: 2,
        configFields: [
          { key: 'baseUrl', label: 'URL', type: 'string', required: true },
          { key: 'mapping', label: 'Mapping', type: 'json', required: false },
        ],
        destinationField: 'baseUrl',
        resources: [{ type: 'case', stateVersion: 3, readActionId: 'ping' }],
        eventChannels: ['case.changed'],
      },
    })

    const reopened = createDesktopNodeConnectorRuntimeService([installRoot])
    expect(reopened.getConnector(installed.connectorId)).toEqual(installed.descriptor)
    await expect(reopened.executeAction({
      connectorId: installed.connectorId,
      actionId: 'ping',
      auth: {},
      input: {},
    })).resolves.toMatchObject({
      ok: true,
      summary: 'pong from versioned artifact',
    })
  })

  it.each(invalidPersistenceContracts)(
    'rejects %s during installation and local loading',
    async (_name, patch) => {
      const tempRoot = await createTempRoot()
      const installRoot = path.join(tempRoot, 'connectors')
      const service = createDesktopNodeConnectorRuntimeService([installRoot])
      const legacySource = connectorArtifactSource({
        connectorId: 'artifact-connector-test',
        summary: 'pong from retained artifact',
      })
      const installed = await service.installFromArtifact({
        artifactBase64: artifactBase64(legacySource),
      })
      const invalidSource = versionedConnectorArtifactSource(patch)

      await expect(service.installFromArtifact({
        artifactBase64: artifactBase64(invalidSource),
      })).rejects.toThrow()
      await expect(readFile(path.join(installed.installedPath, 'connector.js'), 'utf8'))
        .resolves.toEqual(legacySource)

      const reopened = createDesktopNodeConnectorRuntimeService([installRoot])
      await expect(reopened.executeAction({
        connectorId: installed.connectorId,
        actionId: 'ping',
        auth: {},
        input: {},
      })).resolves.toMatchObject({ summary: 'pong from retained artifact' })

      const localRoot = path.join(tempRoot, 'invalid-local-connectors')
      const connectorRoot = path.join(localRoot, installed.connectorId)
      await mkdir(connectorRoot, { recursive: true })
      await writeFile(path.join(connectorRoot, 'connector.js'), invalidSource)
      const localService = createDesktopNodeConnectorRuntimeService([localRoot])
      expect(localService.listConnectors()).toEqual([])
      expect(localService.getConnectorLoadErrors()).toHaveLength(1)
      await expect(localService.executeAction({
        connectorId: installed.connectorId,
        actionId: 'ping',
        auth: {},
        input: {},
      })).rejects.toThrow('Unknown connector')
    },
  )

  it('lists damaged connectors and removes only their own files', async () => {
    const connectorsRoot = path.join(await createTempRoot(), 'connectors')
    const files = {
      'cut-off': 'exports.connector = {',
      'no-name': 'exports.connector = { id: "no-name" }',
      healthy: connectorArtifactSource({ connectorId: 'healthy', summary: 'pong' }),
    }
    for (const [id, source] of Object.entries(files)) {
      await mkdir(path.join(connectorsRoot, id), { recursive: true })
      await writeFile(path.join(connectorsRoot, id, 'connector.js'), source)
    }
    await mkdir(path.join(connectorsRoot, 'empty'))
    await mkdir(path.join(connectorsRoot, 'my-notes', 'drafts'), { recursive: true })
    await mkdir(path.join(connectorsRoot, 'locked'), { mode: 0 })
    const handlers = createDesktopConnectorHandlers(createDesktopNodeConnectorRuntimeService([path.dirname(connectorsRoot), connectorsRoot]))

    const damagedIds = async () => (await handlers['connectors:list']()).damaged.map((connector) => connector.id)
    expect(await damagedIds()).toEqual(['cut-off', 'empty', 'no-name'])

    await writeFile(path.join(connectorsRoot, 'no-name', 'connector.js'), connectorArtifactSource({ connectorId: 'no-name', summary: 'repaired' }))
    for (const id of ['healthy', 'no-name', 'my-notes', '..', '.']) {
      await expect(handlers['connectors:removeDamaged']({ connectorId: id })).rejects.toThrow()
    }
    for (const id of ['cut-off', 'empty']) await handlers['connectors:removeDamaged']({ connectorId: id })
    expect(await damagedIds()).toEqual([])
    await expect(readdir(connectorsRoot)).resolves.toEqual(['healthy', 'locked', 'my-notes', 'no-name'])
  })

  it('rejects artifacts declaring an unsupported contract version during installation', async () => {
    const tempRoot = await createTempRoot()
    const installRoot = path.join(tempRoot, 'connectors')
    const service = createDesktopNodeConnectorRuntimeService([installRoot])
    const futureSource = `${connectorArtifactSource({
      connectorId: 'future-connector-test',
      summary: 'future',
    })}
exports.connector.metadata = { contractVersion: 999 }
`

    await expect(
      service.installFromArtifact({
        artifactBase64: artifactBase64(futureSource),
      }),
    ).rejects.toThrow('contract version 999')
    expect(service.getConnector('future-connector-test')).toBeNull()
  })
})
