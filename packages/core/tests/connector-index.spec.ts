import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  assertFirstPartyRemoteUrl,
  installConnectorFromIndex,
} from '../src/features/connectors/desktop-connector-index'
import { createDesktopNodeConnectorRuntimeService } from '../src/features/connectors/node'

describe('first-party connector URL policy', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('allows a connector file from the releases of its own repository', () => {
    expect(() =>
      assertFirstPartyRemoteUrl(
        'https://github.com/bitsentry-ai/bitsentry-connector-sentry/releases/download/v0.4.0/sentry.connector.js',
        'artifacts',
      ),
    ).not.toThrow()
  })

  it.each([
    'https://github.com/bitsentry-ai/desktop-ce/releases/download/v0.4.0/sentry.connector.js',
    'https://github.com/bitsentry-ai/bitsentry-connector-github/releases/download/v0.4.0/sentry.connector.js',
    'https://github.com/someone-else/bitsentry-connector-sentry/releases/download/v0.4.0/sentry.connector.js',
  ])('rejects a GitHub file outside the connector repository: %s', (url) => {
    expect(() => assertFirstPartyRemoteUrl(url, 'artifacts')).toThrow('Remote connector artifacts')
  })

  it('keeps connector indexes restricted to the R2 origin', () => {
    expect(() =>
      assertFirstPartyRemoteUrl(
        'https://github.com/bitsentry-ai/bitsentry-connector-sentry/releases/download/v0.4.0/index.yaml',
        'indexes',
      ),
    ).toThrow('Remote connector indexes')
  })

  it('installs an artifact only when its SHA-256 matches the index', async () => {
    const tempRoot = await mkdtemp(path.join(tmpdir(), 'bitsentry-connector-index-'))
    try {
      const artifactBytes = Buffer.from(
        'exports.connector = { id: "demo", name: "Demo", version: "1.0.0", description: "Demo connector.", auth: { fields: [] }, actions: [] };\n',
        'utf8',
      )
      await writeFile(path.join(tempRoot, 'demo.connector.js'), artifactBytes)
      const runtime = createDesktopNodeConnectorRuntimeService([path.join(tempRoot, 'connectors')])
      const installWithChecksum = async (sha256: string) => {
        const indexUrl = path.join(tempRoot, 'index.yaml')
        await writeFile(
          indexUrl,
          [
            'connectors:',
            '  demo:',
            '    description: Demo connector.',
            '    artifactUrl: ./demo.connector.js',
            `    sha256: ${JSON.stringify(sha256)}`,
            '',
          ].join('\n'),
        )
        return installConnectorFromIndex({ runtime, name: 'demo', indexUrl })
      }

      await expect(installWithChecksum('0'.repeat(64))).rejects.toThrow('SHA-256 mismatch')
      await expect(installWithChecksum('not-a-valid-sha256')).rejects.toThrow('Invalid sha256 checksum')
      expect(runtime.listConnectors()).toEqual([])

      await expect(
        installWithChecksum(createHash('sha256').update(artifactBytes).digest('hex')),
      ).resolves.toMatchObject({ connectorId: 'demo', name: 'demo' })
      expect(runtime.listConnectors()).toEqual([expect.objectContaining({ id: 'demo' })])
    } finally {
      await rm(tempRoot, { recursive: true, force: true })
    }
  })

  it('refuses remote index entries without a sha256 checksum before download', async () => {
    const indexUrl = 'https://downloads.bitsentry.ai/connectors/index.yaml'
    const requestedUrls: string[] = []
    vi.stubGlobal('fetch', async (url: string | URL) => {
      requestedUrls.push(String(url))
      return new Response(
        [
          'connectors:',
          '  demo:',
          '    description: Unchecked remote connector.',
          '    artifactUrl: https://github.com/bitsentry-ai/bitsentry-connector-demo/releases/download/v1.0.0/demo.connector.js',
          '',
        ].join('\n'),
        { status: 200 },
      )
    })

    await expect(
      installConnectorFromIndex({
        runtime: createDesktopNodeConnectorRuntimeService([]),
        name: 'demo',
        indexUrl,
      }),
    ).rejects.toThrow('missing a sha256 checksum')
    expect(requestedUrls).toEqual([indexUrl])
  })
})
