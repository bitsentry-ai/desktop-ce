import { app } from 'electron'
import { enableCompileCache } from 'node:module'
import { configureDesktopCompileCache } from './configure-desktop-compile-cache'

configureDesktopCompileCache({ app, enableCompileCache })

// macOS can deliver a launch deep link (OAuth callback) before main.ts has
// registered its handler, so hold those URLs until it has.
const launchUrls: string[] = []
const holdLaunchUrl = (event: Electron.Event, url: string): void => {
  event.preventDefault()
  launchUrls.push(url)
}
app.on('open-url', holdLaunchUrl)

if (process.env.BITSENTRY_DESKTOP_SMOKE_TEST === '1' && process.platform === 'darwin') {
  app.commandLine.appendSwitch('use-mock-keychain')
}

import('./main').then(() => {
  app.removeListener('open-url', holdLaunchUrl)
  for (const url of launchUrls.splice(0)) {
    app.emit('open-url', { preventDefault: () => {} }, url)
  }
}).catch((error: unknown) => {
  // Surface a failed load as an uncaught exception, as when this module loaded main directly.
  setImmediate(() => {
    throw error
  })
})
