import { describe, expect, it } from 'vitest'

import { createDesktopPermissionRequestHandler, keepWindowOnItsPage } from '../src/features/desktop/desktop-electron-shell'

describe('Desktop Electron permission requests', () => {
  it('allows sanitized clipboard writes and denies unrelated permissions', () => {
    const decisions: boolean[] = []
    const handler = createDesktopPermissionRequestHandler()

    handler({}, 'clipboard-sanitized-write', (allowed: boolean) => {
      decisions.push(allowed)
    })
    handler({}, 'media', (allowed: boolean) => {
      decisions.push(allowed)
    })

    expect(decisions).toEqual([true, false])
  })
})

describe('Desktop window navigation', () => {
  const page = 'file:///Applications/BitSentry.app/renderer/index.html'

  it.each([
    { url: page, stays: true, opened: [] },
    { url: 'file:///Users/me/Downloads/evil.html', stays: false, opened: [] },
    { url: 'file://attacker/share/renderer/index.html', stays: false, opened: [] },
    { url: 'https://bitsentry.ai/docs', stays: false, opened: ['https://bitsentry.ai/docs'] },
  ])('handles a link to $url', ({ url, stays, opened }) => {
    const externalUrls: string[] = []
    let loads = true
    keepWindowOnItsPage({
      getURL: () => page,
      setWindowOpenHandler: () => undefined,
      on: (_name, listener) => {
        ;(listener as (event: { preventDefault: () => void }, url: string) => void)({ preventDefault: () => { loads = false } }, url)
      },
    }, (external) => { externalUrls.push(external) })

    expect({ loads, externalUrls }).toEqual({ loads: stays, externalUrls: opened })
  })
})
