import { createRequire } from 'node:module'

export type ElectronAppLike = {
  getPath(name: 'userData'): string
  getVersion(): string
}

function isElectronApp(value: unknown): value is ElectronAppLike {
  if (value === null || typeof value !== 'object') {
    return false
  }

  return 'getPath' in value &&
    typeof value.getPath === 'function' &&
    'getVersion' in value &&
    typeof value.getVersion === 'function'
}

export function tryGetElectronApp(): ElectronAppLike | null {
  try {
    const runtimeRequire = createRequire(typeof __filename === 'string' ? __filename : import.meta.url)
    const electron: unknown = runtimeRequire('electron')
    if (electron === null || typeof electron !== 'object' || Array.isArray(electron)) {
      return null
    }

    if (!('app' in electron)) {
      return null
    }
    const { app } = electron
    if (isElectronApp(app)) {
      return app
    }
  } catch {
    return null
  }

  return null
}

export async function clearWindowStorage(): Promise<void> {
  const runtimeRequire = createRequire(typeof __filename === 'string' ? __filename : import.meta.url)
  const { session } = runtimeRequire('electron') as typeof import('electron')
  await session.defaultSession.clearStorageData({ storages: ['localstorage'] })
}

export function getRuntimeAppVersion(fallback = '0.0.0'): string {
  const electronApp = tryGetElectronApp()
  if (electronApp !== null) {
    return electronApp.getVersion()
  }

  const envVersion = process.env.npm_package_version?.trim()
  if (envVersion !== undefined && envVersion !== '') {
    return envVersion
  }

  return fallback
}
