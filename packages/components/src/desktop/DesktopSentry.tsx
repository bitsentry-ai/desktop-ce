import type { JsonInputObject } from '../json.types'
import { captureDesktopAnalyticsException } from './DesktopPosthogRenderer'

type DesktopSentryClient = ReturnType<typeof import('@sentry/react').getClient>
type DesktopSentryTracingIntegration = ReturnType<typeof import('@sentry/react').browserTracingIntegration>
type DesktopSentryProfilingIntegration = ReturnType<typeof import('@sentry/react').browserProfilingIntegration>
type DesktopReactInit = (options: unknown) => void

type DesktopSentryRuntime = {
  init: (
    options: { integrations: unknown[]; tracesSampleRate: number; profileSessionSampleRate: number },
    reactInit: DesktopReactInit,
  ) => void
  browserTracingIntegration: () => DesktopSentryTracingIntegration
  browserProfilingIntegration: () => DesktopSentryProfilingIntegration
  setTag: (key: string, value: string) => void
  setContext: (name: string, context: JsonInputObject) => void
  setUser: (user: { id: string; email?: string } | null) => void
  captureException: (error: unknown, options?: { extra: JsonInputObject }) => void
  captureMessage: (message: string, options: { level: 'info' | 'warning' | 'error'; extra?: JsonInputObject }) => void
  getClient: () => DesktopSentryClient
  startBrowserTracingNavigationSpan: (
    client: unknown,
    span: { name: string; op: string },
    context: { url: string },
  ) => void
}

export type DesktopSentryApi = {
  initSentryRenderer: () => Promise<void>
  syncSentryUser: (user: { id: number; email: string | null } | null) => void
  captureRendererException: (error: unknown, context?: JsonInputObject) => void
  captureRendererMessage: (message: string, level?: 'info' | 'warning' | 'error', context?: JsonInputObject) => void
  traceDesktopNavigation: (routeName: string) => void
}

export type DesktopSentryRuntimeModule = {
  sentryRuntime: DesktopSentryRuntime
  reactInit: DesktopReactInit
}

type DesktopSentryBridge = {
  analytics: { getContext: () => Promise<{ appVersion: string; releaseChannel: string; platform: string | number }> }
  sentry: { rendererShouldInit: () => Promise<boolean> }
}

const TRACES_SAMPLE_RATE = 0.2
const PROFILE_SESSION_SAMPLE_RATE = 0.1

let initialized = false
let PRODUCT_NAME = 'bitsentry-desktop'
let loadConfiguredSentryRuntime: (() => Promise<DesktopSentryRuntimeModule>) | null = null
let configuredSentryRuntime: DesktopSentryRuntime | null = null

export function configureDesktopSentryRuntime({
  loadSentryRuntime,
  productName,
}: {
  loadSentryRuntime: () => Promise<DesktopSentryRuntimeModule>
  productName?: string
}): DesktopSentryApi {
  loadConfiguredSentryRuntime = loadSentryRuntime
  configuredSentryRuntime = null
  if (typeof productName === 'string' && productName.trim().length > 0) PRODUCT_NAME = productName.trim()
  return {
    initSentryRenderer,
    syncSentryUser,
    captureRendererException,
    captureRendererMessage,
    traceDesktopNavigation,
  }
}

function warnSentryFailure(action: string, error: unknown): void {
  console.warn(`[sentry] Failed to ${action}`, error)
}

function logSentry(message: string, details?: JsonInputObject): void {
  if (details !== undefined) console.info('[sentry]', message, JSON.stringify(details))
  else console.info('[sentry]', message)
}

function getDesktopSentryBridge(): DesktopSentryBridge {
  const bridge = (window as { bitsentry?: unknown }).bitsentry as DesktopSentryBridge | undefined
  if (
    bridge?.analytics === undefined ||
    bridge?.sentry === undefined ||
    typeof bridge.analytics.getContext !== 'function' ||
    typeof bridge.sentry.rendererShouldInit !== 'function'
  ) {
    throw new Error('Desktop Sentry bridge is unavailable')
  }
  return bridge
}

async function initSentryRenderer(): Promise<void> {
  if (initialized) return
  if (loadConfiguredSentryRuntime === null) {
    warnSentryFailure('initialize renderer telemetry', new Error('Desktop Sentry runtime is unavailable'))
    return
  }

  try {
    const shouldInit = await getDesktopSentryBridge().sentry.rendererShouldInit()
    if (!shouldInit) {
      logSentry('Renderer telemetry skipped because consent is disabled or the main-process DSN is unavailable')
      return
    }
  } catch {
    logSentry('Renderer telemetry skipped because the preload bridge is not ready')
    return
  }

  let analyticsContext: { appVersion: string; releaseChannel: string; platform: string } | undefined
  try {
    const context = await getDesktopSentryBridge().analytics.getContext()
    analyticsContext = {
      appVersion: context.appVersion,
      releaseChannel: context.releaseChannel,
      platform: String(context.platform),
    }
  } catch (error: unknown) {
    warnSentryFailure('load renderer telemetry context', error)
  }

  try {
    const { sentryRuntime, reactInit } = await loadConfiguredSentryRuntime()
    configuredSentryRuntime = sentryRuntime
    sentryRuntime.init(
      {
        integrations: [sentryRuntime.browserTracingIntegration(), sentryRuntime.browserProfilingIntegration()],
        tracesSampleRate: TRACES_SAMPLE_RATE,
        profileSessionSampleRate: PROFILE_SESSION_SAMPLE_RATE,
      },
      reactInit,
    )
    sentryRuntime.setTag('product', PRODUCT_NAME)
    sentryRuntime.setTag('runtime', 'renderer')
    if (analyticsContext !== undefined) {
      sentryRuntime.setTag('release_channel', analyticsContext.releaseChannel)
      sentryRuntime.setTag('platform', analyticsContext.platform)
      sentryRuntime.setContext('desktop_app', analyticsContext)
    }
    initialized = true
    logSentry('Initialized renderer telemetry', {
      tracesSampleRate: TRACES_SAMPLE_RATE,
      profileSessionSampleRate: PROFILE_SESSION_SAMPLE_RATE,
      releaseChannel: analyticsContext?.releaseChannel,
      appVersion: analyticsContext?.appVersion,
      platform: analyticsContext?.platform,
    })
  } catch (error: unknown) {
    warnSentryFailure('initialize renderer telemetry', error)
  }
}

function syncSentryUser(user: { id: number; email: string | null } | null): void {
  if (!initialized || configuredSentryRuntime === null) return
  try {
    configuredSentryRuntime.setUser(user === null ? null : { id: String(user.id), email: user.email ?? undefined })
  } catch (error: unknown) {
    warnSentryFailure('sync user context', error)
  }
}

export function captureRendererException(error: unknown, context?: JsonInputObject): void {
  try {
    captureDesktopAnalyticsException(error)
  } catch (captureError: unknown) {
    console.warn('[posthog] Failed to forward desktop exception', captureError)
  }
  if (!initialized || configuredSentryRuntime === null) return
  try {
    if (context === undefined) configuredSentryRuntime.captureException(error)
    else configuredSentryRuntime.captureException(error, { extra: context })
  } catch (captureError: unknown) {
    warnSentryFailure('capture renderer exception', captureError)
  }
}

function captureRendererMessage(
  message: string,
  level: 'info' | 'warning' | 'error' = 'info',
  context?: JsonInputObject,
): void {
  if (!initialized || configuredSentryRuntime === null) return
  try {
    configuredSentryRuntime.captureMessage(message, { level, extra: context })
  } catch (captureError: unknown) {
    warnSentryFailure('capture renderer message', captureError)
  }
}

function traceDesktopNavigation(routeName: string): void {
  if (!initialized || configuredSentryRuntime === null) return
  const client = configuredSentryRuntime.getClient()
  if (client === undefined || typeof window === 'undefined') return
  try {
    configuredSentryRuntime.startBrowserTracingNavigationSpan(
      client,
      { name: routeName, op: 'navigation' },
      { url: window.location.origin + routeName },
    )
  } catch (error: unknown) {
    warnSentryFailure('record route navigation span', error)
  }
}
