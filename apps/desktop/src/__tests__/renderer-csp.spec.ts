import { afterEach, describe, expect, it, vi } from 'vitest'
import { build, type InlineConfig } from 'vite'

async function builtPolicy(posthogKey: string, posthogHost: string): Promise<Map<string, string>> {
  vi.resetModules()
  vi.stubEnv('BITSENTRY_POSTHOG_KEY', posthogKey)
  vi.stubEnv('BITSENTRY_POSTHOG_HOST', posthogHost)
  const { default: config } = await import('../../electron.vite.config')
  const { renderer } = config as { renderer: InlineConfig }
  const result = await build({
    configFile: false,
    logLevel: 'silent',
    root: renderer.root,
    define: renderer.define,
    build: { write: false },
    plugins: [{ name: 'page-only', enforce: 'pre', load: (id) => (id.endsWith('.html') ? undefined : '') }],
  })
  const files = [result].flat().flatMap((bundle) => ('output' in bundle ? bundle.output : []))
  const page = files.find((file) => file.fileName === 'index.html')
  const html = page?.type === 'asset' ? page.source.toString() : ''
  const policy = /Content-Security-Policy"\s+content="([^"]+)"/.exec(html)?.[1] ?? ''
  return new Map(policy.split('; ').map((directive) => {
    const [name = '', ...sources] = directive.split(' ')
    return [name, sources.join(' ')]
  }))
}

describe('renderer content security policy', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('blocks everything the built page does not list', async () => {
    const policy = await builtPolicy('', 'https://eu.i.posthog.com')
    for (const directive of ['default-src', 'connect-src', 'frame-src', 'form-action', 'worker-src', 'base-uri']) {
      expect([directive, policy.get(directive)]).toEqual([directive, "'none'"])
    }
  })

  it.each([
    ['https://eu.i.posthog.com', 'https://eu.i.posthog.com https://eu-assets.i.posthog.com'],
    ['https://eu.posthog.com/', 'https://eu.posthog.com https://eu.i.posthog.com https://eu-assets.i.posthog.com'],
    ['https://us.posthog.com', 'https://us.posthog.com https://us.i.posthog.com https://us-assets.i.posthog.com'],
    ['https://app.posthog.com', 'https://us.i.posthog.com https://us-assets.i.posthog.com'],
    ['https://app.i.posthog.com', 'https://app.i.posthog.com https://us.i.posthog.com https://us-assets.i.posthog.com'],
    ['https://us-assets.i.posthog.com', 'https://us-assets.i.posthog.com https://us.i.posthog.com'],
    ['https://eu-assets.i.posthog.com', 'https://eu-assets.i.posthog.com https://eu.i.posthog.com'],
    [' ', 'https://us.i.posthog.com https://us-assets.i.posthog.com'],
    ['https://posthog.example/ingest', 'https://posthog.example'],
    ['https://posthog.example:8443/', 'https://posthog.example:8443'],
    ['https://foo.i.posthog.com.proxy.example', 'https://foo.i.posthog.com.proxy.example'],
  ])('lets a build with PostHog host "%s" connect only to PostHog', async (host, sources) => {
    expect((await builtPolicy('phc_test', host)).get('connect-src')).toBe(sources)
  })

  it.each(['eu.i.posthog.com', 'localhost:8000'])('stops the build when the PostHog host is "%s"', async (host) => {
    await expect(builtPolicy('phc_test', host)).rejects.toThrow(`The PostHog host is not a web address: ${host}`)
  })

  it.each([
    'https://us.i.posthog.com.proxy.example',
    'https://eu.posthog.com:8443',
    'https://us.posthog.com.',
    'HTTPS://APP.POSTHOG.COM',
    'https://app.posthog.com/ingest',
  ])('stops the build when posthog-js would take "%s" for PostHog Cloud', async (host) => {
    await expect(builtPolicy('phc_test', host)).rejects.toThrow('Write the PostHog Cloud host as https://us.i.posthog.com or https://eu.i.posthog.com')
  })

  it('treats a blank PostHog key as no key', async () => {
    expect((await builtPolicy(' ', 'https://eu.i.posthog.com')).get('connect-src')).toBe("'none'")
  })
})
