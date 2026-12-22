import { installDesktopShortcuts } from './DesktopCommandPalette'
import { installIncidentSessions, leaveIncidentSessions } from '../investigation/incidents/useIncidentAgentEvents'
import { openIncidentRoute } from '../investigation/incidents/openIncidentRoute'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { installI18n, I18nProvider } from '@bitsentry-ce/i18n'
import { createMemoryRouter, RouterProvider } from 'react-router-dom'
import { installRunbookCatalogUpdates } from './runbook/useRunbookCatalogFlow'
import { installRunbookExecutionEvents } from '../runbook/executionEvents'
import { createRoot } from 'react-dom/client'
import type { ComponentType } from 'react'
import type { DesktopStateBootstrapProps } from './DesktopStateBootstrapView'
import { installDesktopWorkspace } from './desktop-state/installDesktopWorkspace'
import { BitsentryServicesProvider } from '../services/context'
import type { BitsentryServicePorts } from '../services/contracts'
import { createDesktopRouteAnalytics } from './createDesktopRouteAnalytics'
import { startTour } from '../tutorial/useTour'
import { installNavbar } from '../layout/Navbar'
import { ThemeProvider } from '../theme'
import { refreshDesktopProviderConfigs } from './useDesktopProviderConfigs'
import { captureRendererException } from './DesktopSentryRenderer'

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
  const root = createRoot(container, {
    onCaughtError: (error, errorInfo) => {
      console.error(error, errorInfo)
      captureRendererException(error, { componentStack: errorInfo.componentStack ?? null })
    },
  })
  const queryClient = new QueryClient({ defaultOptions: { queries: { networkMode: 'always' }, mutations: { networkMode: 'always' } } })
  const stopExecutionEvents = installRunbookExecutionEvents(services.runbooks, queryClient)
  const stopSessions = services.agent === undefined ? undefined : installIncidentSessions(services.agent, queryClient)

  let editedIncident: string | null = null
  const workspace = installDesktopWorkspace()
  const localeState = installI18n()
  const router = createMemoryRouter([{
    path: '*',
    element: <DesktopStateBootstrap workspace={workspace}><App /></DesktopStateBootstrap>,
  }], { initialEntries: [readInitialRoute()] })
  const stopShortcuts = installDesktopShortcuts((path) => { void router.navigate(path) })
  const navbar = installNavbar(queryClient, services, async (signal) => {
    await localeState.loaded
    await startTour('main', { signal })
  })
  const trackRoute = createDesktopRouteAnalytics()
  const routeChanged = () => {
    const { pathname, search, hash } = router.state.location
    syncRouteUrl(pathname + search + hash)
    navbar.navigate(pathname, search)
    if (!workspace.getSnapshot() || !localeState.getSnapshot()) return
    if (pathname.startsWith('/incidents')) {
      editedIncident = openIncidentRoute(search, editedIncident, (path) => { void router.navigate(path, { replace: true }) })
    } else {
      editedIncident = null
      leaveIncidentSessions()
    }
    trackRoute(pathname, hash)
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
  const refreshProviders = () => { void refreshDesktopProviderConfigs(queryClient) }
  window.addEventListener('focus', refreshProviders)
  window.addEventListener('unload', () => {
    window.removeEventListener('focus', refreshProviders)
    try {
      root.unmount()
    } finally {
      stopLocale()
      stopWorkspace()
      stopSessions?.()
      stopShortcuts()
      navbar.dispose()
      stopCatalog()
      stopNavigation()
      router.dispose()
      localeState.dispose()
      workspace.dispose()
      stopExecutionEvents()
    }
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
