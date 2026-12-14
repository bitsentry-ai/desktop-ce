import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  assertFirstPartyRemoteUrl,
  installPluginFromIndex,
} from '../src/features/plugins/desktop-plugin-index'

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
    ).toThrow('Remote plugin artifacts')
  })

  it('keeps plugin indexes restricted to the R2 origin', () => {
    expect(() =>
      assertFirstPartyRemoteUrl(
        'https://github.com/bitsentry-ai/desktop-ce/releases/download/plugin-catalog/index.yaml',
        'indexes',
      ),
    ).toThrow('Remote plugin indexes')
  })

  it('verifies artifact SHA-256 and refuses tampered artifacts before install', async () => {
    const tempRoot = await mkdtemp(path.join(tmpdir(), 'bitsentry-plugin-index-'))
    try {
      const artifactBytes = Buffer.from('exports.plugin = { id: "demo" };\n', 'utf8')
      const validSha256 = createHash('sha256').update(artifactBytes).digest('hex')
      const wrongSha256 = '0'.repeat(64)
      await writeFile(path.join(tempRoot, 'demo.plugin.js'), artifactBytes)

      const validIndexPath = path.join(tempRoot, 'valid-index.yaml')
      await writeFile(
        validIndexPath,
        [
          'plugins:',
          '  demo:',
          '    description: Demo plugin.',
          '    artifactUrl: ./demo.plugin.js',
          `    sha256: ${JSON.stringify(validSha256)}`,
          '',
        ].join('\n'),
      )

      const installFromArtifact = vi.fn(async () => ({
        pluginId: 'demo',
        installedPath: path.join(tempRoot, 'installed', 'demo'),
        extractedEntryPath: 'plugin.js',
      }))

      await expect(
        installPluginFromIndex({
          runtime: { installFromArtifact },
          name: 'demo',
          indexUrl: validIndexPath,
        }),
      ).resolves.toMatchObject({ pluginId: 'demo', name: 'demo' })
      expect(installFromArtifact).toHaveBeenCalledTimes(1)

      const tamperedIndexPath = path.join(tempRoot, 'tampered-index.yaml')
      await writeFile(
        tamperedIndexPath,
        [
          'plugins:',
          '  demo:',
          '    description: Demo plugin.',
          '    artifactUrl: ./demo.plugin.js',
          `    sha256: ${JSON.stringify(wrongSha256)}`,
          '',
        ].join('\n'),
      )

      await expect(
        installPluginFromIndex({
          runtime: { installFromArtifact },
          name: 'demo',
          indexUrl: tamperedIndexPath,
        }),
      ).rejects.toThrow('SHA-256 mismatch')
      expect(installFromArtifact).toHaveBeenCalledTimes(1)

      const malformedIndexPath = path.join(tempRoot, 'malformed-index.yaml')
      await writeFile(
        malformedIndexPath,
        [
          'plugins:',
          '  demo:',
          '    description: Demo plugin.',
          '    artifactUrl: ./demo.plugin.js',
          '    sha256: "not-a-valid-sha256"',
          '',
        ].join('\n'),
      )

      await expect(
        installPluginFromIndex({
          runtime: { installFromArtifact },
          name: 'demo',
          indexUrl: malformedIndexPath,
        }),
      ).rejects.toThrow('Invalid sha256 checksum')
      expect(installFromArtifact).toHaveBeenCalledTimes(1)
    } finally {
      await rm(tempRoot, { recursive: true, force: true })
    }
  })

  it('refuses remote index entries without a sha256 checksum before download', async () => {
    const indexUrl = 'https://plugins.bitsentry.ai/index.yaml'
    const fetchMock = vi.fn(() =>
      Promise.resolve(
        new Response(
          [
            'plugins:',
            '  demo:',
            '    description: Unchecked remote plugin.',
            '    artifactUrl: https://github.com/bitsentry-ai/desktop-ce/releases/download/plugin-catalog/demo.plugin.js',
            '',
          ].join('\n'),
          { status: 200 },
        ),
      ),
    )
    vi.stubGlobal('fetch', fetchMock)

    const installFromArtifact = vi.fn(async () => ({
      pluginId: 'demo',
      installedPath: path.join(tmpdir(), 'demo'),
      extractedEntryPath: 'plugin.js',
    }))

    await expect(
      installPluginFromIndex({
        runtime: { installFromArtifact },
        name: 'demo',
        indexUrl,
      }),
    ).rejects.toThrow('missing a sha256 checksum')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(installFromArtifact).not.toHaveBeenCalled()
  })
})
