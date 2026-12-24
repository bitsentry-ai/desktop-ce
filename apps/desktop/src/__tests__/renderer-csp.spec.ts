import { readFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

async function connectSources(posthogKey: string, posthogHost: string): Promise<string> {
  vi.resetModules()
  vi.stubEnv('BITSENTRY_POSTHOG_KEY', posthogKey)
  vi.stubEnv('BITSENTRY_POSTHOG_HOST', posthogHost)
  const { default: config } = await import('../../electron.vite.config')
  const { renderer } = config as { renderer: { define: Record<string, string> } }
  return JSON.parse(renderer.define['import.meta.env.VITE_CONNECT_SRC']) as string
}

describe('renderer content security policy', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('takes its connect sources from the build and allows no frames', () => {
    const html = readFileSync(path.resolve(__dirname, '../renderer/index.html'), 'utf8')
    expect(html).toContain("connect-src %VITE_CONNECT_SRC%; frame-src 'none';")
  })

  it('lets the window connect to nothing in a build without a PostHog key', async () => {
    await expect(connectSources('', 'https://eu.i.posthog.com')).resolves.toBe("'none'")
  })

  it('lets the window connect only to PostHog in a build with a key', async () => {
    await expect(connectSources('phc_test', 'https://eu.i.posthog.com')).resolves.toBe(
      'https://eu.i.posthog.com https://eu-assets.i.posthog.com',
    )
  })

  it('lists a self-hosted PostHog once', async () => {
    await expect(connectSources('phc_test', 'https://posthog.example/ingest')).resolves.toBe('https://posthog.example')
  })
})
