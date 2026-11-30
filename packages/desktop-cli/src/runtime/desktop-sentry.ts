import log from 'electron-log'
import {
  createDesktopSentryBindings,
  type DesktopSentryPort,
} from '@bitsentry-ce/core/features/analytics'
import { getRuntimeAppVersion } from './electron-app.js'

declare global {
  var __BITSENTRY_TEST_LOAD_SENTRY_MAIN__: (() => Promise<DesktopSentryPort>) | undefined
}

function loadSentryMainRuntime(): Promise<DesktopSentryPort> {
  if (typeof globalThis.__BITSENTRY_TEST_LOAD_SENTRY_MAIN__ === 'function') {
    return globalThis.__BITSENTRY_TEST_LOAD_SENTRY_MAIN__()
  }

  const sentryMainModule = '@sentry/electron/main'
  return import(sentryMainModule).then((module) => module as unknown as DesktopSentryPort)
}

const desktopSentry = createDesktopSentryBindings({
  runtime: { getRuntimeAppVersion },
  logger: log,
  loadSentryMain: () => loadSentryMainRuntime(),
})

export function hasSentryDsn() { return desktopSentry.hasSentryDsn(); }
export function isSentryEnabled(...args: Parameters<typeof desktopSentry.isSentryEnabled>) { return desktopSentry.isSentryEnabled(...args); }
export function setSentryEnabled(...args: Parameters<typeof desktopSentry.setSentryEnabled>) { return desktopSentry.setSentryEnabled(...args); }
export function initSentryMain() { return desktopSentry.initSentryMain(); }
export function initSentryIfEnabled(...args: Parameters<typeof desktopSentry.initSentryIfEnabled>) { return desktopSentry.initSentryIfEnabled(...args); }
export function closeSentry() { return desktopSentry.closeSentry(); }
export function captureException(...args: Parameters<typeof desktopSentry.captureException>) {
  desktopSentry.captureException(...args)
}
export function captureMessage(...args: Parameters<typeof desktopSentry.captureMessage>) {
  desktopSentry.captureMessage(...args)
}
export function addBreadcrumb(...args: Parameters<typeof desktopSentry.addBreadcrumb>) {
  desktopSentry.addBreadcrumb(...args)
}

export function startTransaction(name: string, op: string): unknown {
  return desktopSentry.startTransaction(name, op)
}
