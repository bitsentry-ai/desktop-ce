import log from 'electron-log'
import {
  createDesktopSentryBindings,
  type DesktopSentryPort,
  type DesktopSentrySpan,
} from '@bitsentry-ce/core/features/analytics'
import type { DesktopEdition } from '@bitsentry-ce/core/features/desktop/desktop-edition-identity'
import { getRuntimeAppVersion } from './electron-app.js'

declare global {
  var __BITSENTRY_TEST_LOAD_SENTRY_MAIN__: (() => Promise<DesktopSentryPort>) | undefined
}

function isDesktopSentryPort(value: unknown): value is DesktopSentryPort {
  if (value === null || typeof value !== 'object') return false
  return 'IPCMode' in value &&
    'init' in value && typeof value.init === 'function' &&
    'setTag' in value && typeof value.setTag === 'function' &&
    'setContext' in value && typeof value.setContext === 'function' &&
    'close' in value && typeof value.close === 'function' &&
    'captureException' in value && typeof value.captureException === 'function' &&
    'captureMessage' in value && typeof value.captureMessage === 'function' &&
    'addBreadcrumb' in value && typeof value.addBreadcrumb === 'function' &&
    'startInactiveSpan' in value && typeof value.startInactiveSpan === 'function'
}

function loadSentryMainRuntime(): Promise<DesktopSentryPort> {
  if (typeof globalThis.__BITSENTRY_TEST_LOAD_SENTRY_MAIN__ === 'function') {
    return globalThis.__BITSENTRY_TEST_LOAD_SENTRY_MAIN__()
  }

  const sentryMainModule = '@sentry/electron/main'
  return import(sentryMainModule).then((module: unknown) => {
    if (!isDesktopSentryPort(module)) {
      throw new Error('The Sentry main module does not implement the desktop Sentry port.')
    }
    return module
  })
}

const desktopSentry = createDesktopSentryBindings({
  runtime: { getRuntimeAppVersion },
  logger: log,
  loadSentryMain: () => loadSentryMainRuntime(),
})

export function hasSentryDsn() { return desktopSentry.hasSentryDsn(); }
export function isSentryEnabled(...args: Parameters<typeof desktopSentry.isSentryEnabled>) { return desktopSentry.isSentryEnabled(...args); }
export function setSentryEnabled(...args: Parameters<typeof desktopSentry.setSentryEnabled>) { return desktopSentry.setSentryEnabled(...args); }
export function initSentryMain(edition: DesktopEdition = 'ce') { return desktopSentry.initSentryMain(edition); }
export function initSentryIfEnabled(db: Parameters<typeof desktopSentry.initSentryIfEnabled>[0], edition: DesktopEdition = 'ce') { return desktopSentry.initSentryIfEnabled(db, edition); }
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

export function startTransaction(name: string, op: string): DesktopSentrySpan | undefined {
  return desktopSentry.startTransaction(name, op)
}
