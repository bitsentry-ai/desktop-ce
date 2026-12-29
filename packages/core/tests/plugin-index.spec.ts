import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  assertFirstPartyRemoteUrl,
  installPluginFromIndex,
} from '../src/features/plugins/desktop-plugin-index'
import { createDesktopNodePluginRuntimeService } from '../src/features/plugins/node'

describe('first-party plugin URL policy', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('allows artifacts from the Desktop CE GitHub release path', () => {
    expect(() =>
      assertFirstPartyRemoteUrl(
        'https://github.com/bitsentry-ai/desktop-ce/releases/download/plugin-catalog/sentry.plugin.js',
        'artifacts',
      ),
    ).not.toThrow()
  })

  it('rejects GitHub URLs outside the Desktop CE release path', () => {
    expect(() =>
      assertFirstPartyRemoteUrl(
        'https://github.com/bitsentry-ai/bitsentry-plugin-sentry/releases/download/v0.1.0/sentry.plugin.js',
        'artifacts',
      ),
    ).toThrow('Remote connector artifacts')
  })

  it('keeps plugin indexes restricted to the R2 origin', () => {
    expect(() =>
      assertFirstPartyRemoteUrl(
        'https://github.com/bitsentry-ai/desktop-ce/releases/download/plugin-catalog/index.yaml',
        'indexes',
      ),
    ).toThrow('Remote connector indexes')
  })

  it('installs an artifact only when its SHA-256 matches the index', async () => {
    const tempRoot = await mkdtemp(path.join(tmpdir(), 'bitsentry-plugin-index-'))
    try {
      const artifactBytes = Buffer.from(
        'exports.plugin = { id: "demo", name: "Demo", version: "1.0.0", description: "Demo plugin.", auth: { fields: [] }, actions: [] };\n',
        'utf8',
      )
      await writeFile(path.join(tempRoot, 'demo.plugin.js'), artifactBytes)
      const runtime = createDesktopNodePluginRuntimeService([path.join(tempRoot, 'plugins')])
      const installWithChecksum = async (sha256: string) => {
        const indexUrl = path.join(tempRoot, 'index.yaml')
        await writeFile(
          indexUrl,
          [
            'plugins:',
            '  demo:',
            '    description: Demo plugin.',
            '    artifactUrl: ./demo.plugin.js',
            `    sha256: ${JSON.stringify(sha256)}`,
            '',
          ].join('\n'),
        )
        return installPluginFromIndex({ runtime, name: 'demo', indexUrl })
      }

      await expect(installWithChecksum('0'.repeat(64))).rejects.toThrow('SHA-256 mismatch')
      await expect(installWithChecksum('not-a-valid-sha256')).rejects.toThrow('Invalid sha256 checksum')
      expect(runtime.listPlugins()).toEqual([])

      await expect(
        installWithChecksum(createHash('sha256').update(artifactBytes).digest('hex')),
      ).resolves.toMatchObject({ pluginId: 'demo', name: 'demo' })
      expect(runtime.listPlugins()).toEqual([expect.objectContaining({ id: 'demo' })])
    } finally {
      await rm(tempRoot, { recursive: true, force: true })
    }
  })

  it('refuses remote index entries without a sha256 checksum before download', async () => {
    const indexUrl = 'https://plugins.bitsentry.ai/index.yaml'
    const requestedUrls: string[] = []
    vi.stubGlobal('fetch', async (url: string | URL) => {
      requestedUrls.push(String(url))
      return new Response(
        [
          'plugins:',
          '  demo:',
          '    description: Unchecked remote plugin.',
          '    artifactUrl: https://github.com/bitsentry-ai/desktop-ce/releases/download/plugin-catalog/demo.plugin.js',
          '',
        ].join('\n'),
        { status: 200 },
      )
    })

    await expect(
      installPluginFromIndex({
        runtime: createDesktopNodePluginRuntimeService([]),
        name: 'demo',
        indexUrl,
      }),
    ).rejects.toThrow('missing a sha256 checksum')
    expect(requestedUrls).toEqual([indexUrl])
  })
})
