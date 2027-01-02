import type { JsonInputObject } from '../json.types'
import {
  configureDesktopPosthogRuntime,
  type DesktopPosthogApi,
} from './DesktopPosthog'

type ConfigureDesktopPosthogRendererRuntimeInput = {
  posthogKey?: string
  posthogHost?: string
}

let desktopPosthogApi: DesktopPosthogApi | null = null

export function configureDesktopPosthogRendererRuntime({
  posthogKey,
  posthogHost,
}: ConfigureDesktopPosthogRendererRuntimeInput): DesktopPosthogApi {
  desktopPosthogApi = configureDesktopPosthogRuntime({
    loadPosthogClient: async () =>
      (await import('posthog-js/dist/module.full.no-external.js')).default,
    posthogKey,
    posthogHost,
  })

  return desktopPosthogApi
}

function getDesktopPosthogApi(): DesktopPosthogApi {
  if (desktopPosthogApi === null) {
    throw new Error('Desktop PostHog renderer runtime has not been configured')
  }

  return desktopPosthogApi
}

export async function initDesktopAnalytics(): Promise<void> {
  await getDesktopPosthogApi().initDesktopAnalytics()
}

export function captureDesktopAnalyticsEvent(
  event: string,
  properties?: JsonInputObject,
): void {
  getDesktopPosthogApi().captureDesktopAnalyticsEvent(event, properties)
}

export function captureDesktopAnalyticsException(error: unknown): void {
  getDesktopPosthogApi().captureDesktopAnalyticsException(error)
}

export function captureDesktopPageview(path: string): void {
  getDesktopPosthogApi().captureDesktopPageview(path)
}
