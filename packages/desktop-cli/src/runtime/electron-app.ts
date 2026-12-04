import * as electron from 'electron'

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
    const electronModule: unknown = electron
    if (electronModule === null || typeof electronModule !== 'object' || Array.isArray(electronModule)) {
      return null
    }

    if (!('app' in electronModule)) {
      return null
    }
    const { app } = electronModule
    if (isElectronApp(app)) {
      return app
    }
  } catch {
    return null
  }

  return null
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
