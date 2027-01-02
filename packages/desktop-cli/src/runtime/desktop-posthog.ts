import {
  getDesktopAnalyticsContext as getSharedDesktopAnalyticsContext,
  type DesktopAnalyticsContext,
  type DesktopAnalyticsSettingsDb,
} from '@bitsentry-ce/core/features/analytics/desktop-posthog'
import type { DesktopEdition } from '@bitsentry-ce/core/features/desktop/desktop-edition-identity'
import { getRuntimeAppVersion } from './electron-app.js'

export {
  markDesktopFirstRunCaptured,
  type DesktopAnalyticsContext,
} from '@bitsentry-ce/core/features/analytics/desktop-posthog'

export function getDesktopAnalyticsContext(
  db: DesktopAnalyticsSettingsDb,
  edition: DesktopEdition = 'ce',
): Promise<DesktopAnalyticsContext> {
  return getSharedDesktopAnalyticsContext(db, { getRuntimeAppVersion }, edition)
}
