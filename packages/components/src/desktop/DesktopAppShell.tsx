import { lazy, Suspense, type ComponentType } from 'react'
import { Navigate, Route, Routes } from 'react-router-dom'
import { loadNamespaces } from '@bitsentry-ce/i18n'
import { BELOW_PAGE_HEADER_PX } from '../layout/TopBar'
import { Toaster } from '../ui/toaster'
import { Toaster as Sonner } from '../ui/sonner'
import { TooltipProvider } from '../ui/tooltip'
import IncidentsPage from '../investigation/Incidents'
import { getDesktopConnectionStatus } from '../services/desktop-local-services'
import { DesktopBetaFeedbackPrompts } from './DesktopBetaFeedbackPrompts'
import { DesktopCommandPalette } from './DesktopCommandPalette'
import { captureDesktopAnalyticsEvent } from './DesktopPosthogRenderer'
import OfflineIndicator from './OfflineIndicator'
import UpdateBanner from './UpdateBanner'

const RunbookResultsPage = lazy(() =>
  Promise.all([import('../runbook/ResultsPage'), loadNamespaces(['runbooks', 'errors'])]).then(([page]) => page),
)
const UsagePage = lazy(() =>
  Promise.all([import('../usage/UsagePage'), loadNamespaces(['usage'])]).then(([page]) => page),
)
const DesktopConnectorsPage = lazy(() =>
  Promise.all([import('./DesktopConnectorsPage'), loadNamespaces(['settings'])]).then(([page]) => page),
)
const TourIncidentsPreview = lazy(() => import('../tutorial/previews/TourIncidentsPreview'))
const TourRunbooksPreview = lazy(() =>
  Promise.all([import('../tutorial/previews/TourRunbooksPreview'), loadNamespaces(['runbooks'])]).then(([page]) => page),
)
const TourResultsPreview = lazy(() =>
  Promise.all([import('../tutorial/previews/TourResultsPreview'), loadNamespaces(['runbooks'])]).then(([page]) => page),
)
const TourRunbookCreationPreview = lazy(() =>
  Promise.all([import('../tutorial/previews/TourRunbookCreationPreview'), loadNamespaces(['runbooks'])]).then(([page]) => page),
)
const TourDataSourcesPreview = lazy(() =>
  Promise.all([import('../tutorial/previews/TourDataSourcesPreview'), loadNamespaces(['runbooks'])]).then(([page]) => page),
)

type DesktopAppShellProps = {
  AppSettingsPage: ComponentType
  RunbookPage: ComponentType
  includeExtendedTourRoutes?: boolean
}

export function DesktopAppShell({
  AppSettingsPage,
  RunbookPage,
  includeExtendedTourRoutes = false,
}: DesktopAppShellProps) {
  return (
    <TooltipProvider>
      <DesktopCommandPalette>
        <DesktopBetaFeedbackPrompts
          captureDesktopAnalyticsEvent={captureDesktopAnalyticsEvent}
        />
        <OfflineIndicator getDesktopConnectionStatus={getDesktopConnectionStatus} />
        <UpdateBanner />
        {/* Below the page header, so a toast never covers Send or a button in the header. */}
        <Toaster viewportStyle={{ top: BELOW_PAGE_HEADER_PX, bottom: 'auto' }} />
        <Sonner position="top-right" offset={{ top: BELOW_PAGE_HEADER_PX }} />
        <Suspense fallback={null}>
          <Routes>
            <Route path="/app-settings" element={<AppSettingsPage />} />
            <Route path="/incidents" element={<IncidentsPage />} />
            <Route path="/runbooks" element={<RunbookPage />} />
            <Route path="/results" element={<RunbookResultsPage />} />
            <Route path="/usage" element={<UsagePage />} />
            <Route path="/connectors" element={<DesktopConnectorsPage />} />

            <Route path="/tour/incidents" element={<TourIncidentsPreview />} />
            <Route path="/tour/runbooks" element={<TourRunbooksPreview />} />
            <Route path="/tour/results" element={<TourResultsPreview />} />

            {includeExtendedTourRoutes && (
              <>
                <Route
                  path="/tour/runbook-creation"
                  element={<TourRunbookCreationPreview />}
                />
                <Route
                  path="/tour/data-sources"
                  element={<TourDataSourcesPreview />}
                />
              </>
            )}

            <Route path="*" element={<Navigate to="/incidents" replace />} />
          </Routes>
        </Suspense>
      </DesktopCommandPalette>
    </TooltipProvider>
  )
}
