import { configureDesktopSentryRuntime } from './DesktopSentry'

export const {
  initSentryRenderer,
  captureRendererException,
  traceDesktopNavigation,
} = configureDesktopSentryRuntime({
  loadSentryRuntime: async () => (await import('./DesktopSentryRendererRuntime')).default,
})
