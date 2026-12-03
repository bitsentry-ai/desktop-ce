import { installDesktopShortcuts } from './DesktopCommandPalette'
import { installComposerModifiers } from '../chat/composerDispatch'
import { installIncidentSessions, useIncidentSessionStore } from '../investigation/incidents/useIncidentAgentEvents'
import { installIncidentProviderUpdates } from '../investigation/incidents/useIncidentProviderSelection'
import { useIncidentDraftStore } from '../investigation/incidents/incidentDraftStore'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { installI18n, I18nProvider } from '@bitsentry-ce/i18n'
import { createMemoryRouter, RouterProvider } from 'react-router-dom'
import { installRunbookCatalogUpdates } from './runbook/useRunbookCatalogFlow'
import { installRunbookProviderUpdates } from './runbook/useRunbookResourceData'
import { installDesktopUpdater } from './useDesktopUpdaterState'
import { createRoot } from 'react-dom/client'
import type { ComponentType } from 'react'
import type { DesktopStateBootstrapProps } from './DesktopStateBootstrap'
import { BitsentryServicesProvider } from '../services'
import type { BitsentryServicePorts } from '../services/contracts'
import { captureDesktopAnalyticsEvent, captureDesktopPageview } from './DesktopPosthogRenderer'
import { traceDesktopNavigation } from './DesktopSentryRenderer'
import { installDesktopFeedbackPrompts } from './DesktopBetaFeedbackPrompts'
import { startTour } from '../tutorial/useTour'
import { installNavbar } from '../layout/Navbar'
import { installTheme, ThemeProvider } from '../theme'

const E2E_ENABLED_STORAGE_KEY = 'bitsentry.e2e.enabled'
const E2E_INITIAL_ROUTE_STORAGE_KEY = 'bitsentry.e2e.initialRoute'

function readInitialRoute(): string {
  if (typeof window === 'undefined') return '/'

  try {
    if (window.localStorage.getItem(E2E_ENABLED_STORAGE_KEY) !== 'true') {
      return '/'
    }

    const route = window.localStorage.getItem(E2E_INITIAL_ROUTE_STORAGE_KEY)
    if (route === null || !route.startsWith('/') || route.startsWith('//')) return '/'

    return route
  } catch {
    return '/'
  }
}

function syncRouteUrl(path: string): void {
  if (window.location.protocol !== 'http:' && window.location.protocol !== 'https:') return
  const current = window.location.pathname + window.location.search + window.location.hash
  if (current !== path) window.history.replaceState(null, '', path)
}

export async function renderDesktopRendererEntry(options: {
  App: ComponentType
  DesktopStateBootstrap: ComponentType<DesktopStateBootstrapProps>
  installDesktopWorkspace: () => DesktopStateBootstrapProps['workspace']
  services: BitsentryServicePorts
  initDesktopAnalytics: () => void
  initSentryRenderer: () => Promise<void>
}): Promise<void> {
  const {
    App,
    DesktopStateBootstrap,
    services,
    initDesktopAnalytics,
    initSentryRenderer,
  } = options

  // Initialize Sentry before first render so startup crashes are captured.
  await initSentryRenderer()
  initDesktopAnalytics()

  const container = document.getElementById('root') as HTMLElement
  const root = createRoot(container)
  installTheme()
  const queryClient = new QueryClient()

  const stopProviderUpdates = installRunbookProviderUpdates(queryClient)
  const stopIncidentProviderUpdates = installIncidentProviderUpdates(queryClient)
  let editedIncident: string | null = null
  let stopSessions: (() => void) | undefined
  const stopModifiers = installComposerModifiers()
  const stopFeedback = installDesktopFeedbackPrompts(captureDesktopAnalyticsEvent)
  const stopUpdater = installDesktopUpdater(queryClient)
  const workspace = options.installDesktopWorkspace()
  const localeState = installI18n()
  const router = createMemoryRouter([{
    path: '*',
    element: <DesktopStateBootstrap workspace={workspace}><App /></DesktopStateBootstrap>,
  }], { initialEntries: [readInitialRoute()] })
  const stopShortcuts = installDesktopShortcuts((path) => { void router.navigate(path) })
  const navbar = installNavbar(queryClient, services)
  let previousPath: string | undefined
  let previousSection: string | undefined
  const routeChanged = () => {
    const { pathname, search, hash } = router.state.location
    syncRouteUrl(pathname + search + hash)
    navbar.navigate(pathname, search)
    if (!workspace.getSnapshot() || !localeState.getSnapshot()) return
    if (pathname === '/incidents') {
      if (services.agent !== undefined) stopSessions ??= installIncidentSessions(services.agent)
      const query = new URLSearchParams(search)
      const id = query.get('id')
      if (editedIncident !== id) useIncidentSessionStore.getState().queueEditor.leave()
      editedIncident = id
      const prompt = query.get('prompt')
      if (id !== null && prompt !== null) {
        useIncidentDraftStore.getState().setDraft(id, decodeURIComponent(prompt))
        void router.navigate(`/incidents?id=${id}`, { replace: true })
      }
    } else {
      stopSessions?.()
      stopSessions = undefined
    }
    if (previousPath !== pathname) {
      captureDesktopPageview(pathname)
      if (previousPath !== undefined) traceDesktopNavigation(pathname)
      previousPath = pathname
    }
    if (pathname !== '/app-settings') {
      previousSection = undefined
      return
    }
    const section = decodeURIComponent(hash.slice(1)) || 'overview'
    if (section !== previousSection) captureDesktopAnalyticsEvent('desktop_settings_section_viewed', { section })
    previousSection = section
  }
  const stopCatalog = installRunbookCatalogUpdates(queryClient, (rows) => {
    const { pathname, search } = router.state.location
    const id = new URLSearchParams(search).get('id')
    if (pathname === '/runbooks' && id !== null && !rows.some(row => row.id === id)) {
      void router.navigate('/runbooks')
    }
  })
  const stopNavigation = router.subscribe(routeChanged)
  const stopWorkspace = workspace.subscribe(routeChanged)
  const stopLocale = localeState.subscribe(routeChanged)
  routeChanged()
  const tourObserver = new MutationObserver(() => {
    if (!container.querySelector('[data-tour="nav-incidents"]')) return
    tourObserver.disconnect()
    void startTour('main', localeState.instance.t)
  })
  tourObserver.observe(container, { childList: true, subtree: true })
  window.addEventListener('unload', () => {
    tourObserver.disconnect()
    stopLocale()
    stopWorkspace()
    stopSessions?.()
    stopIncidentProviderUpdates()
    stopShortcuts()
    navbar.dispose()
    stopCatalog()
    stopNavigation()
    router.dispose()
    localeState.dispose()
    workspace.dispose()
    stopModifiers()
    stopFeedback()
    stopUpdater?.()
    stopProviderUpdates()
  }, { once: true })
  root.render(
    <QueryClientProvider client={queryClient}>
      <I18nProvider localeState={localeState}>
        <ThemeProvider>
          <BitsentryServicesProvider services={services}>
            <RouterProvider router={router} />
          </BitsentryServicesProvider>
        </ThemeProvider>
      </I18nProvider>
    </QueryClientProvider>,
  )
}
