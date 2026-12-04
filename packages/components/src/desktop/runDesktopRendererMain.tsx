import type { ComponentType } from 'react'
import { DesktopStateBootstrapView as DesktopStateBootstrap } from './DesktopStateBootstrapView'
import {
  configureDesktopPosthogRendererRuntime,
  initDesktopAnalytics,
} from './DesktopPosthogRenderer'
import { renderDesktopRendererEntry } from './renderDesktopRendererEntry'
import { initSentryRenderer } from './DesktopSentryRenderer'
import { localBitsentryServices } from './DesktopLocalServicesRuntime'

type RunDesktopRendererMainOptions = {
  App: ComponentType
  posthogKey: string
  posthogHost: string
}

export async function runDesktopRendererMain({
  App,
  posthogKey,
  posthogHost,
}: RunDesktopRendererMainOptions): Promise<void> {
  configureDesktopPosthogRendererRuntime({
    posthogKey,
    posthogHost,
  })

  await renderDesktopRendererEntry({
    App,
    DesktopStateBootstrap,
    services: localBitsentryServices,
    initDesktopAnalytics: () => {
      void initDesktopAnalytics()
    },
    initSentryRenderer,
  })
}
