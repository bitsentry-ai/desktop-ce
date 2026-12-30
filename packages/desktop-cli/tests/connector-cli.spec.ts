import { createHash, randomUUID } from 'node:crypto'
import { LocalConnectorCredentialsStore } from '../src/runtime/connector-credentials-store'
import { mkdtemp, readFile, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import path from 'path'
import { pathToFileURL } from 'url'

import {
  runRunbooksCli,
  type RunbookCliRuntimeFactory,
} from '../src/cli/runRunbooksCli'
import { afterEach, describe, expect, it, vi } from 'vitest'

type FetchInput = string | URL | Request

const unusedRunbookRuntimeFactory: RunbookCliRuntimeFactory = () =>
  Promise.reject(new Error('Connector commands must not create the runbook runtime'))

describe('connector CLI lifecycle', () => {
  const tempRoots: string[] = []
  // Simulate an injected OS credential provider without storing its key on disk.
  const protectedValues = new Map<string, string>()
  const testCipher = {
    encrypt(value: string) {
      const id = randomUUID()
      protectedValues.set(id, value)
      return id
    },
    decrypt(id: string) {
      const value = protectedValues.get(id)
      if (value === undefined) throw new Error('Unavailable test credential')
      return value
    },
  }

  afterEach(async () => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    await Promise.all(
      tempRoots.map((tempRoot) => rm(tempRoot, { recursive: true, force: true })),
    )
    tempRoots.length = 0
    protectedValues.clear()
  })

  async function writeConnectorArtifact(input: {
    tempRoot: string
    connectorId: string
  }): Promise<string> {
    const artifactPath = path.join(input.tempRoot, `${input.connectorId}.connector.js`)
    await writeFile(
      artifactPath,
      `
exports.connector = {
  id: '${input.connectorId}',
  name: 'CLI Connector Test',
  version: '1.0.0',
  description: 'A downloadable BitSentry code connector exercised through the CLI.',
  auth: {
    fields: [
      { key: 'token', label: 'Token', type: 'string', required: false, secret: true },
    ],
  },
  actions: [
    {
      id: 'ping',
      title: 'Ping',
      description: 'Confirms the CLI can execute installed connector-owned code.',
      riskLevel: 'read',
      fields: [
        { key: 'name', label: 'Name', type: 'string', required: true },
      ],
      execute(context) {
        return {
          ok: true,
          status: 200,
          summary: 'pong for ' + context.input.name,
          data: {
            connectorRoot: context.host.connectorRoot,
            token: context.auth.token ?? null,
          },
        }
      },
    },
  ],
}
`,
    )

    return artifactPath
  }

  async function writeConnectorIndex(input: {
    tempRoot: string
    connectorName: string
    artifactPath: string
  }): Promise<string> {
    const indexPath = path.join(input.tempRoot, 'index.yaml')
    await writeFile(
      indexPath,
      [
        'connectors:',
        `  ${input.connectorName}:`,
        '    description: Test connector from a first-party index.',
        `    artifactUrl: ${JSON.stringify(path.basename(input.artifactPath))}`,
        '',
      ].join('\n'),
    )

    return indexPath
  }

  async function runConnectorCli(args: string[]): Promise<string> {
    const chunks: string[] = []
    const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      let chunkText = String(chunk)
      if (Buffer.isBuffer(chunk)) {
        chunkText = chunk.toString('utf-8')
      }
      chunks.push(chunkText)
      return true
    })

    try {
      await runRunbooksCli(
        unusedRunbookRuntimeFactory,
        ['node', 'bitsentry', ...args],
        {
          createConnectorCredentialsStore: (directory) =>
            new LocalConnectorCredentialsStore(directory, () => testCipher),
        },
      )
      return chunks.join('')
    } finally {
      write.mockRestore()
    }
  }

  function parseJson<T>(output: string): T {
    return JSON.parse(output) as T
  }

  it('installs, lists, configures, executes, updates, and removes an indexed single-file connector', async () => {
    const tempRoot = await mkdtemp(path.join(tmpdir(), 'bitsentry-connector-cli-'))
    tempRoots.push(tempRoot)

    const artifactPath = await writeConnectorArtifact({
      tempRoot,
      connectorId: 'cli-connector-test',
    })
    const indexPath = await writeConnectorIndex({
      tempRoot,
      connectorName: 'cli-connector-test',
      artifactPath,
    })
    const indexUrl = pathToFileURL(indexPath).toString()
    const connectorDirectory = path.join(tempRoot, 'connectors')

    const installOutput = await runConnectorCli([
      'connector',
      'install',
      'cli-connector-test',
      '--index-url',
      indexUrl,
      '--connector-dir',
      connectorDirectory,
      '--json',
    ])
    const installResult = parseJson(installOutput) as {
      connectorId: string
      installedPath: string
      descriptor: { id: string; actions: Array<{ id: string }> }
      artifactUrl: string
    }

    expect(installResult.connectorId).toBe('cli-connector-test')
    expect(installResult.installedPath).toBe(path.join(connectorDirectory, 'cli-connector-test'))
    expect(installResult.artifactUrl).toBe(path.resolve(tempRoot, path.basename(artifactPath)))
    expect(installResult.descriptor.actions).toEqual([
      expect.objectContaining({ id: 'ping' }),
    ])

    const listOutput = await runConnectorCli([
      'connector',
      'list',
      '--connector-dir',
      connectorDirectory,
      '--json',
    ])
    const listResult = parseJson(listOutput) as Array<{ id: string }>
    expect(listResult).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: 'cli-connector-test' })]),
    )

    const infoOutput = await runConnectorCli([
      'connector',
      'info',
      'cli-connector-test',
      '--connector-dir',
      connectorDirectory,
      '--json',
    ])
    const infoResult = parseJson(infoOutput) as { id: string; name: string }
    expect(infoResult).toMatchObject({
      id: 'cli-connector-test',
      name: 'CLI Connector Test',
    })

    const configureOutput = await runConnectorCli([
      'connector',
      'configure',
      'cli-connector-test',
      '--connector-dir',
      connectorDirectory,
      '--user-data-dir',
      tempRoot,
      '--auth-json',
      '{"token":"abc123"}',
      '--json',
    ])
    expect(parseJson(configureOutput)).toEqual({
      connectorId: 'cli-connector-test',
      updatedKeys: ['token'],
    })

    const showConfigOutput = await runConnectorCli([
      'connector',
      'show-config',
      'cli-connector-test',
      '--connector-dir',
      connectorDirectory,
      '--user-data-dir',
      tempRoot,
      '--json',
    ])
    expect(parseJson(showConfigOutput)).toEqual({
      connectorId: 'cli-connector-test',
      values: {
        token: '********',
      },
    })

    const executeOutput = await runConnectorCli([
      'connector',
      'execute',
      '--connector-id',
      'cli-connector-test',
      '--action-id',
      'ping',
      '--connector-dir',
      connectorDirectory,
      '--user-data-dir',
      tempRoot,
      '--input-json',
      '{"name":"Theo"}',
      '--json',
    ])
    expect(parseJson(executeOutput)).toMatchObject({
      ok: true,
      status: 200,
      summary: 'pong for Theo',
      data: {
        connectorRoot: path.join(connectorDirectory, 'cli-connector-test'),
        token: 'abc123',
      },
    })

    const updateOutput = await runConnectorCli([
      'connector',
      'update',
      'cli-connector-test',
      '--index-url',
      indexUrl,
      '--connector-dir',
      connectorDirectory,
      '--json',
    ])
    expect(parseJson(updateOutput)).toMatchObject({
      connectorId: 'cli-connector-test',
      descriptor: {
        id: 'cli-connector-test',
      },
    })

    const removeOutput = await runConnectorCli([
      'connector',
      'remove',
      'cli-connector-test',
      '--connector-dir',
      connectorDirectory,
      '--user-data-dir',
      tempRoot,
      '--json',
    ])
    expect(parseJson(removeOutput)).toEqual({
      connectorId: 'cli-connector-test',
      removed: true,
    })
  })

  it('rejects indexes that include versioning fields', async () => {
    const tempRoot = await mkdtemp(path.join(tmpdir(), 'bitsentry-connector-cli-'))
    tempRoots.push(tempRoot)

    const indexPath = path.join(tempRoot, 'index.yaml')
    await writeFile(
      indexPath,
      [
        'connectors:',
        '  github:',
        '    version: 1.0.0',
        '    artifactUrl: github.connector.js',
        '',
      ].join('\n'),
    )

    await expect(
      runConnectorCli([
        'connector',
        'install',
        'github',
        '--index-url',
        pathToFileURL(indexPath).toString(),
        '--connector-dir',
        path.join(tempRoot, 'connectors'),
        '--json',
      ]),
    ).rejects.toThrow('version')
  })

  it('rejects remote connector artifacts outside the first-party origin', async () => {
    const tempRoot = await mkdtemp(path.join(tmpdir(), 'bitsentry-connector-cli-'))
    tempRoots.push(tempRoot)

    const indexUrl = 'https://downloads.bitsentry.ai/connectors/index.yaml'
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(
          new Response(
            [
              'connectors:',
              '  github:',
              '    description: Test connector from the remote first-party index.',
              '    artifactUrl: https://example.com/github.connector.js',
              '',
            ].join('\n'),
            { status: 200 },
          ),
        ),
      ),
    )

    await expect(
      runConnectorCli([
        'connector',
        'install',
        'github',
        '--index-url',
        indexUrl,
        '--connector-dir',
        path.join(tempRoot, 'connectors'),
        '--json',
      ]),
    ).rejects.toThrow('Remote connector artifacts')
  })

  it('accepts a connector file from the releases of its own repository', async () => {
    const tempRoot = await mkdtemp(path.join(tmpdir(), 'bitsentry-connector-cli-'))
    tempRoots.push(tempRoot)

    const artifactPath = await writeConnectorArtifact({
      tempRoot,
      connectorId: 'github-release-connector-test',
    })
    const artifact = await readFile(artifactPath)
    const sha256 = createHash('sha256').update(artifact).digest('hex')
    const indexUrl = 'https://downloads.bitsentry.ai/connectors/index.yaml'
    const artifactUrl =
      'https://github.com/bitsentry-ai/bitsentry-connector-github-release-connector-test/releases/download/v1.0.0/github-release-connector-test.connector.js'
    const fetchMock = vi.fn((input: FetchInput) => {
      const url = input instanceof Request ? input.url : input.toString()
      if (url === indexUrl) {
        return new Response(
          [
            'connectors:',
            '  github-release-connector-test:',
            '    description: Test connector from a GitHub release.',
            `    artifactUrl: ${artifactUrl}`,
            `    sha256: ${sha256}`,
            '',
          ].join('\n'),
          { status: 200 },
        )
      }

      if (url === artifactUrl) {
        return new Response(artifact, { status: 200 })
      }

      return new Response('not found', { status: 404, statusText: 'Not Found' })
    })
    vi.stubGlobal('fetch', fetchMock)

    const installOutput = await runConnectorCli([
      'connector',
      'install',
      'github-release-connector-test',
      '--index-url',
      indexUrl,
      '--connector-dir',
      path.join(tempRoot, 'connectors'),
      '--json',
    ])

    expect(parseJson(installOutput)).toMatchObject({
      connectorId: 'github-release-connector-test',
      artifactUrl,
    })
  })

  it('installs one connector from an HTTPS first-party index without bundling implementations', async () => {
    const tempRoot = await mkdtemp(path.join(tmpdir(), 'bitsentry-connector-cli-'))
    tempRoots.push(tempRoot)

    const artifactPath = await writeConnectorArtifact({
      tempRoot,
      connectorId: 'remote-index-connector-test',
    })
    const artifact = await readFile(artifactPath)
    const sha256 = createHash('sha256').update(artifact).digest('hex')
    const indexUrl = 'https://downloads.bitsentry.ai/connectors/index.yaml'
    const artifactUrl = 'https://downloads.bitsentry.ai/connectors/remote-index-connector-test.connector.js'
    const fetchMock = vi.fn((input: FetchInput) => {
      let url: string
      if (typeof input === 'string') {
        url = input
      } else if (input instanceof URL) {
        url = input.toString()
      } else {
        url = input.url
      }
      if (url === indexUrl) {
        return new Response(
          [
            'connectors:',
            '  remote-index-connector-test:',
            '    description: Test connector from the remote first-party index.',
            '    artifactUrl: ./remote-index-connector-test.connector.js',
            `    sha256: ${sha256}`,
            '',
          ].join('\n'),
          { status: 200 },
        )
      }

      if (url === artifactUrl) {
        return new Response(artifact, { status: 200 })
      }

      return new Response('not found', { status: 404, statusText: 'Not Found' })
    })
    vi.stubGlobal('fetch', fetchMock)

    const connectorDirectory = path.join(tempRoot, 'connectors')
    const installOutput = await runConnectorCli([
      'connector',
      'install',
      'remote-index-connector-test',
      '--index-url',
      indexUrl,
      '--connector-dir',
      connectorDirectory,
      '--json',
    ])
    const installResult = parseJson(installOutput) as {
      connectorId: string
      artifactUrl: string
      descriptor: { id: string }
    }

    expect(installResult).toMatchObject({
      connectorId: 'remote-index-connector-test',
      artifactUrl,
      descriptor: { id: 'remote-index-connector-test' },
    })
  })

  it('refuses to install a remote artifact whose SHA-256 does not match the index', async () => {
    const tempRoot = await mkdtemp(path.join(tmpdir(), 'bitsentry-connector-cli-'))
    tempRoots.push(tempRoot)

    const artifactPath = await writeConnectorArtifact({
      tempRoot,
      connectorId: 'tampered-connector-test',
    })
    const artifact = await readFile(artifactPath)
    const indexUrl = 'https://downloads.bitsentry.ai/connectors/index.yaml'
    const artifactUrl = 'https://downloads.bitsentry.ai/connectors/tampered-connector-test.connector.js'
    vi.stubGlobal(
      'fetch',
      vi.fn((input: FetchInput) => {
        const url = input instanceof Request ? input.url : input.toString()
        if (url === indexUrl) {
          return new Response(
            [
              'connectors:',
              '  tampered-connector-test:',
              '    description: Tampered connector fixture.',
              '    artifactUrl: ./tampered-connector-test.connector.js',
              `    sha256: ${'a'.repeat(64)}`,
              '',
            ].join('\n'),
            { status: 200 },
          )
        }
        if (url === artifactUrl) {
          return new Response(artifact, { status: 200 })
        }
        return new Response('not found', { status: 404 })
      }),
    )

    await expect(
      runConnectorCli([
        'connector',
        'install',
        'tampered-connector-test',
        '--index-url',
        indexUrl,
        '--connector-dir',
        path.join(tempRoot, 'connectors'),
        '--json',
      ]),
    ).rejects.toThrow('SHA-256 mismatch')
  })
})
