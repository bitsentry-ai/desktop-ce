import type { JsonInputObject } from '../json.types'

type DesktopPosthogClient = {
  init: (apiKey: string, options: JsonInputObject) => void
  identify: (distinctId: string, properties?: JsonInputObject) => void
  capture: (event: string, properties?: JsonInputObject) => void
  captureException?: (error: unknown) => void
}

export type DesktopAnalyticsUser = {
  id: number | string
  email?: string | null
  firstName?: string | null
  lastName?: string | null
  totpEnabled?: boolean
}

export type DesktopPosthogApi = {
  initDesktopAnalytics: () => Promise<void>
  syncDesktopAnalyticsUser: (user: DesktopAnalyticsUser | null) => void
  captureDesktopAnalyticsEvent: (event: string, properties?: JsonInputObject) => void
  captureDesktopAnalyticsException: (error: unknown) => void
  captureDesktopPageview: (path: string) => void
}

type ConfigureDesktopPosthogRuntimeInput = {
  loadPosthogClient: () => Promise<DesktopPosthogClient>
  posthogKey?: string
  posthogHost?: string
  productName?: string
}

type DesktopAnalyticsContext = {
  installationId: string | null
  telemetryEnabled: boolean
  shouldCaptureFirstRun: boolean
  appVersion: string
  releaseChannel: string
  platform: string
}

type DesktopAnalyticsBridge = {
  analytics: {
    getContext: () => Promise<DesktopAnalyticsContext>
    markFirstRunCaptured: () => Promise<{ ok: boolean }>
  }
}

type AnalyticsEventEnvelope = { event: string; properties?: JsonInputObject }

const SIMPLE_BETA_EVENTS = new Map<string, string>([
  ['desktop_first_run', 'onboarding_started'],
  ['desktop_runbook_created', 'runbook_created'],
  ['desktop_runbook_action_saved', 'runbook_step_added'],
  ['desktop_runbook_actions_reordered', 'runbook_edited'],
  ['desktop_runbook_action_deleted', 'runbook_edited'],
  ['desktop_runbook_import_flow_started', 'runbook_import_started'],
])

const DESKTOP_ACTION_SUCCESS_EVENTS = new Map<string, string[]>([
  ['agent:start', ['session_created']],
  ['runbooks:execute', ['runbook_run_started']],
  ['runbooks:export', ['session_exported']],
  ['runbooks:exportToFile', ['session_exported']],
  ['runbooks:import', ['runbook_imported']],
  ['runbooks:importFromFile', ['runbook_imported']],
  ['errorSources:create', ['connection_attempted', 'source_created', 'connection_succeeded']],
  ['errorSources:testConnection', ['connection_attempted', 'connection_succeeded']],
  ['errorSources:triggerSync', ['source_sync_started']],
  ['settings:updateGeneral', ['settings_updated']],
  ['settings:updateSecurity', ['settings_updated']],
])

const LAST_APP_OPENED_AT_KEY = 'bitsentry.analytics.lastAppOpenedAt'

let loadConfiguredPosthogClient: (() => Promise<DesktopPosthogClient>) | null = null
let configuredPosthogClient: DesktopPosthogClient | null = null
let POSTHOG_KEY = ''
let POSTHOG_HOST = 'https://us.i.posthog.com'
let PRODUCT_NAME = 'bitsentry-desktop'
let initialized = false
let initPromise: Promise<void> | null = null
let analyticsContext: DesktopAnalyticsContext | null = null
let telemetryEnabled: boolean | null = null
const pendingEvents: AnalyticsEventEnvelope[] = []
const pendingExceptions: unknown[] = []
let lastIdentifyFingerprint: string | null = null
let pendingIdentifyUser: DesktopAnalyticsUser | null = null

function envString(value: string | undefined, fallback = ''): string {
  const trimmed = value?.trim() ?? ''
  return trimmed.length > 0 ? trimmed : fallback
}

function getDesktopAnalyticsBridge(): DesktopAnalyticsBridge {
  const bitsentry = (window as { bitsentry?: unknown }).bitsentry
  const analytics = (bitsentry as DesktopAnalyticsBridge | undefined)?.analytics
  if (
    analytics === undefined ||
    typeof analytics.getContext !== 'function' ||
    typeof analytics.markFirstRunCaptured !== 'function'
  ) {
    throw new Error('Desktop analytics bridge is unavailable')
  }
  return { analytics }
}

export function configureDesktopPosthogRuntime({
  loadPosthogClient,
  posthogKey,
  posthogHost,
  productName,
}: ConfigureDesktopPosthogRuntimeInput): DesktopPosthogApi {
  loadConfiguredPosthogClient = loadPosthogClient
  configuredPosthogClient = null
  POSTHOG_KEY = envString(posthogKey)
  POSTHOG_HOST = envString(posthogHost, 'https://us.i.posthog.com')
  PRODUCT_NAME = envString(productName, 'bitsentry-desktop')
  return {
    initDesktopAnalytics,
    syncDesktopAnalyticsUser,
    captureDesktopAnalyticsEvent,
    captureDesktopAnalyticsException,
    captureDesktopPageview,
  }
}

function logPostHog(message: string, details?: JsonInputObject): void {
  if (details !== undefined) console.info('[posthog]', message, JSON.stringify(details))
  else console.info('[posthog]', message)
}

function warnPostHogFailure(action: string, error: unknown): void {
  console.warn(`[posthog] Failed to ${action}`, error)
}

function withDefaultProperties(properties: JsonInputObject | undefined) {
  return {
    product: PRODUCT_NAME,
    app_version: analyticsContext?.appVersion,
    release_channel: analyticsContext?.releaseChannel,
    platform: analyticsContext?.platform,
    ...properties,
  }
}

function readAppOpenReturnProperties() {
  if (typeof window === 'undefined') return {}
  const now = new Date()
  let daysSinceLastOpen: number | undefined
  try {
    const previous = window.localStorage.getItem(LAST_APP_OPENED_AT_KEY)
    if (previous !== null && previous.length > 0) {
      const diffMs = now.getTime() - new Date(previous).getTime()
      if (Number.isFinite(diffMs)) daysSinceLastOpen = diffMs >= 0 ? Math.floor(diffMs / 86_400_000) : 0
    }
  } catch {
    daysSinceLastOpen = undefined
  }
  const result = {
    days_since_last_open: daysSinceLastOpen,
    returned_after_1_day: typeof daysSinceLastOpen === 'number' && daysSinceLastOpen >= 1,
    returned_after_7_days: typeof daysSinceLastOpen === 'number' && daysSinceLastOpen >= 7,
  }
  try {
    window.localStorage.setItem(LAST_APP_OPENED_AT_KEY, now.toISOString())
  } catch {
    return result
  }
  return result
}

function deriveBetaAnalyticsEvents(event: string, properties?: JsonInputObject): AnalyticsEventEnvelope[] {
  if (event === 'desktop_app_opened') {
    if (properties?.returned_after_1_day === true) {
      return [{ event: 'app_opened', properties }, { event: 'user_returned', properties }]
    }
    return [{ event: 'app_opened', properties }]
  }
  const action = properties?.action
  if (event === 'desktop_action_succeeded' && typeof action === 'string') {
    return (DESKTOP_ACTION_SUCCESS_EVENTS.get(action) ?? []).map((derived) => ({ event: derived, properties }))
  }
  if (event === 'desktop_action_failed' && typeof action === 'string') {
    if (action === 'runbooks:execute') return [{ event: 'runbook_run_failed', properties }]
    if (action.startsWith('errorSources:')) {
      return [
        { event: 'connection_attempted', properties },
        { event: 'connection_failed', properties },
      ]
    }
    if (action === 'agent:start') return [{ event: 'session_failed', properties }]
    return []
  }
  const derivedEvent = SIMPLE_BETA_EVENTS.get(event)
  return derivedEvent === undefined ? [] : [{ event: derivedEvent, properties }]
}

function expandDesktopAnalyticsEvents(event: string, properties?: JsonInputObject): AnalyticsEventEnvelope[] {
  return [{ event, properties }, ...deriveBetaAnalyticsEvents(event, properties)]
}

function abortInitialization(reason?: string): void {
  pendingEvents.length = 0
  pendingExceptions.length = 0
  telemetryEnabled = false
  if (reason !== undefined) warnPostHogFailure('initialize desktop analytics', new Error(reason))
}

function flushPendingEvents(): void {
  if (analyticsContext === null || configuredPosthogClient === null) return
  if (pendingEvents.length > 0) logPostHog('Flushing queued desktop analytics events', { count: pendingEvents.length })
  while (pendingEvents.length > 0) {
    const nextEvent = pendingEvents.shift()
    if (nextEvent === undefined) continue
    try {
      configuredPosthogClient.capture(nextEvent.event, withDefaultProperties(nextEvent.properties))
    } catch (error: unknown) {
      warnPostHogFailure(`capture ${nextEvent.event}`, error)
    }
  }
}

function flushPendingExceptions(): void {
  if (pendingExceptions.length === 0) return
  if (configuredPosthogClient?.captureException === undefined) {
    warnPostHogFailure(
      'capture queued desktop exception',
      new Error('Desktop PostHog exception capture is unavailable'),
    )
    pendingExceptions.length = 0
    return
  }
  while (pendingExceptions.length > 0) {
    const error = pendingExceptions.shift()
    try {
      configuredPosthogClient.captureException(error)
      logPostHog('Captured queued desktop analytics exception')
    } catch (captureError: unknown) {
      warnPostHogFailure('capture queued desktop exception', captureError)
    }
  }
}

export async function initDesktopAnalytics(): Promise<void> {
  if (POSTHOG_KEY.length === 0) {
    logPostHog('Desktop analytics disabled because no PostHog key is configured')
    return
  }
  if (initialized) return

  initPromise ??= (async () => {
    const desktopAnalyticsBridge = getDesktopAnalyticsBridge()
    const context = await desktopAnalyticsBridge.analytics.getContext()
    analyticsContext = context
    telemetryEnabled = context.telemetryEnabled
    logPostHog('Loaded desktop analytics context', {
      telemetryEnabled,
      releaseChannel: context.releaseChannel,
      hasInstallationId: context.installationId !== null,
      shouldCaptureFirstRun: context.shouldCaptureFirstRun,
      appVersion: context.appVersion,
      platform: context.platform,
      host: POSTHOG_HOST,
    })

    if (!telemetryEnabled) {
      abortInitialization()
      logPostHog('Desktop analytics initialization skipped because telemetry consent is disabled')
      return
    }
    if (context.installationId === null) {
      logPostHog('Desktop analytics initialization aborted because installation id is missing')
      abortInitialization('Missing installation id')
      return
    }
    const posthogClient = (await loadConfiguredPosthogClient?.()) ?? null
    if (posthogClient === null) {
      abortInitialization('Desktop PostHog client is unavailable')
      return
    }

    configuredPosthogClient = posthogClient
    posthogClient.init(POSTHOG_KEY, {
      api_host: POSTHOG_HOST,
      autocapture: false,
      capture_pageview: false,
      disable_session_recording: true,
      person_profiles: 'identified_only',
      bootstrap: { distinctID: context.installationId, isIdentifiedID: false },
    })

    initialized = true
    logPostHog('Desktop analytics initialized', {
      distinctId: context.installationId,
      releaseChannel: context.releaseChannel,
      appVersion: context.appVersion,
      host: POSTHOG_HOST,
      personProfiles: 'identified_only',
    })
    captureDesktopAnalyticsEvent('desktop_app_opened', readAppOpenReturnProperties())

    if (context.shouldCaptureFirstRun) {
      captureDesktopAnalyticsEvent('desktop_first_run')
      try {
        await desktopAnalyticsBridge.analytics.markFirstRunCaptured()
        logPostHog('Recorded first-run acknowledgement')
      } catch (error: unknown) {
        warnPostHogFailure('acknowledge first run capture', error)
      }
    }

    if (pendingIdentifyUser !== null) {
      const nextUser = pendingIdentifyUser
      pendingIdentifyUser = null
      syncDesktopAnalyticsUser(nextUser)
    }
    flushPendingEvents()
    flushPendingExceptions()
  })().catch((error: unknown) => {
    initPromise = null
    initialized = false
    analyticsContext = null
    warnPostHogFailure('initialize desktop analytics', error)
  })

  return initPromise
}

export function syncDesktopAnalyticsUser(user: DesktopAnalyticsUser | null): void {
  if (POSTHOG_KEY.length === 0 || telemetryEnabled === false) return
  if (user === null) {
    pendingIdentifyUser = null
    lastIdentifyFingerprint = null
    return
  }
  if (!initialized || analyticsContext === null) {
    pendingIdentifyUser = user
    void initDesktopAnalytics()
    return
  }
  const distinctId = analyticsContext.installationId
  if (distinctId === null) return

  const fingerprint = JSON.stringify({
    distinctId,
    userId: String(user.id),
    email: user.email ?? null,
    firstName: user.firstName ?? null,
    lastName: user.lastName ?? null,
    totpEnabled: user.totpEnabled === true,
  })
  if (lastIdentifyFingerprint === fingerprint || configuredPosthogClient === null) return

  try {
    configuredPosthogClient.identify(distinctId, {
      product: PRODUCT_NAME,
      person_scope: 'installation',
      local_user_id: String(user.id),
      email: user.email ?? undefined,
      first_name: user.firstName ?? undefined,
      last_name: user.lastName ?? undefined,
      totp_enabled: user.totpEnabled === true,
      release_channel: analyticsContext.releaseChannel,
      app_version: analyticsContext.appVersion,
      platform: analyticsContext.platform,
    })
    lastIdentifyFingerprint = fingerprint
    logPostHog('Identified desktop analytics person', {
      distinctId,
      localUserId: String(user.id),
      hasEmail: user.email !== null && user.email !== undefined && user.email.length > 0,
      releaseChannel: analyticsContext.releaseChannel,
    })
  } catch (error: unknown) {
    warnPostHogFailure('identify desktop analytics user', error)
  }
}

export function captureDesktopAnalyticsEvent(event: string, properties?: JsonInputObject): void {
  if (POSTHOG_KEY.length === 0) return
  if (telemetryEnabled === false) {
    logPostHog('Skipped desktop analytics event because telemetry consent is disabled', { event })
    return
  }
  if (!initialized || analyticsContext === null) {
    pendingEvents.push(...expandDesktopAnalyticsEvents(event, properties))
    logPostHog('Queued desktop analytics event until initialization completes', {
      event,
      queueSize: pendingEvents.length,
    })
    void initDesktopAnalytics()
    return
  }
  if (configuredPosthogClient === null) return
  try {
    for (const envelope of expandDesktopAnalyticsEvents(event, properties)) {
      const payload = withDefaultProperties(envelope.properties)
      configuredPosthogClient.capture(envelope.event, payload)
      logPostHog('Captured desktop analytics event', { event: envelope.event, properties: payload })
    }
  } catch (error: unknown) {
    warnPostHogFailure(`capture ${event}`, error)
  }
}

export function captureDesktopAnalyticsException(error: unknown): void {
  if (POSTHOG_KEY.length === 0) return
  if (telemetryEnabled === false) {
    logPostHog('Skipped desktop analytics exception because telemetry consent is disabled')
    return
  }
  if (!initialized || analyticsContext === null) {
    pendingExceptions.push(error)
    logPostHog('Queued desktop analytics exception until initialization completes', {
      queueSize: pendingExceptions.length,
    })
    void initDesktopAnalytics()
    return
  }
  if (configuredPosthogClient?.captureException === undefined) {
    warnPostHogFailure('capture desktop exception', new Error('Desktop PostHog exception capture is unavailable'))
    return
  }
  try {
    configuredPosthogClient.captureException(error)
    logPostHog('Captured desktop analytics exception')
  } catch (captureError: unknown) {
    warnPostHogFailure('capture desktop exception', captureError)
  }
}

export function captureDesktopPageview(path: string): void {
  if (POSTHOG_KEY.length === 0 || typeof window === 'undefined') return
  const pathWithoutHash = (path.split('?')[0] ?? '').split('#')[0] ?? ''
  const safePath = pathWithoutHash.length > 0 ? pathWithoutHash : '/'
  captureDesktopAnalyticsEvent('$pageview', { $current_url: `${window.location.origin}${safePath}`, path: safePath })
  captureDesktopAnalyticsEvent('desktop_page_viewed', { path: safePath })
}
