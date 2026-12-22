import { afterEach, describe, expect, it, vi } from 'vitest'

type AnalyticsContext = {
  installationId: string | null
  telemetryEnabled: boolean
  shouldCaptureFirstRun: boolean
  appVersion: string
  releaseChannel: string
  platform: string
}

function setAnalyticsBridge(telemetryEnabled: boolean): void {
  const context: AnalyticsContext = {
    installationId: 'desktop-installation-test',
    telemetryEnabled,
    shouldCaptureFirstRun: false,
    appVersion: '0.0.0-test',
    releaseChannel: 'preview',
    platform: 'darwin',
  }

  Object.assign(globalThis, {
    window: {
      bitsentry: {
        analytics: {
          getContext: async () => context,
          markFirstRunCaptured: async () => ({ ok: true }),
        },
      },
    },
  })
}

describe('desktop PostHog exception capture', () => {
  afterEach(() => {
    delete (globalThis as { window?: unknown }).window
    vi.resetModules()
  })

  it('queues and captures a renderer exception after consented initialization', async () => {
    setAnalyticsBridge(true)
    const received: unknown[] = []
    const posthog = await import('@bitsentry-ce/components/desktop/DesktopPosthog')
    const api = posthog.configureDesktopPosthogRuntime({
      loadPosthogClient: async () => ({
        init: () => undefined,
        identify: () => undefined,
        capture: () => undefined,
        captureException: (error: unknown) => { received.push(error) },
      }),
      posthogKey: 'phc-test-key',
      posthogHost: 'https://eu.i.posthog.com',
    })
    const error = new Error('desktop dogfood exception')

    api.captureDesktopAnalyticsException(error)
    await api.initDesktopAnalytics()

    expect(received).toEqual([error])
  })

  it('does not capture exceptions without telemetry consent', async () => {
    setAnalyticsBridge(false)
    const received: unknown[] = []
    const posthog = await import('@bitsentry-ce/components/desktop/DesktopPosthog')
    const api = posthog.configureDesktopPosthogRuntime({
      loadPosthogClient: async () => ({
        init: () => undefined,
        identify: () => undefined,
        capture: () => undefined,
        captureException: (error: unknown) => { received.push(error) },
      }),
      posthogKey: 'phc-test-key',
    })

    api.captureDesktopAnalyticsException(new Error('consent-gated exception'))
    await api.initDesktopAnalytics()

    expect(received).toEqual([])
  })
})
