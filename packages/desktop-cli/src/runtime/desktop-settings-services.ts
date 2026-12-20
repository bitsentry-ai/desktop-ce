import {
  composeDesktopServices,
  type DesktopComposedServices,
  DesktopSqliteSettingsRepositoryAdapter,
  type DesktopSettingsRepositoryDatabase,
} from '@bitsentry-ce/core/features/settings'

export type DesktopSettingsServiceDatabase = DesktopSettingsRepositoryDatabase

export type DesktopSettingsServices<TExtraServices extends object = Record<never, never>> =
  DesktopComposedServices<TExtraServices>

export function composeDesktopSettingsServices(
  db: DesktopSettingsServiceDatabase,
): DesktopSettingsServices

export function composeDesktopSettingsServices<TExtraServices extends object>(
  db: DesktopSettingsServiceDatabase,
  options: {
    extraServices: TExtraServices
  },
): DesktopSettingsServices<TExtraServices>

export function composeDesktopSettingsServices<TExtraServices extends object>(
  db: DesktopSettingsServiceDatabase,
  options?: {
    extraServices?: TExtraServices
  },
) {
  const settingsRepository = new DesktopSqliteSettingsRepositoryAdapter(db)
  if (options?.extraServices === undefined) {
    return composeDesktopServices({ settingsRepository })
  }

  return composeDesktopServices({ settingsRepository, extraServices: options.extraServices })
}
