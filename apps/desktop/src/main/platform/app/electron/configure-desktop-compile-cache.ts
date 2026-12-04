import { join, resolve } from 'node:path'
import { getDesktopEditionIdentity } from '@bitsentry-ce/core/features/desktop/desktop-edition-identity'

interface DesktopCompileCacheApp {
  commandLine: {
    getSwitchValue(name: string): string
  }
  getPath(name: 'appData'): string
}

interface ConfigureDesktopCompileCacheOptions {
  app: DesktopCompileCacheApp
  enableCompileCache: typeof import('node:module').enableCompileCache
}

export function configureDesktopCompileCache(options: ConfigureDesktopCompileCacheOptions): boolean {
  try {
    const chosenUserData = options.app.commandLine.getSwitchValue('user-data-dir')
    let profileDir = join(options.app.getPath('appData'), getDesktopEditionIdentity('ce').appDataName)
    if (chosenUserData !== '') profileDir = resolve(chosenUserData)
    options.enableCompileCache(join(profileDir, 'compile-cache'))
    return true
  } catch {
    return false
  }
}
