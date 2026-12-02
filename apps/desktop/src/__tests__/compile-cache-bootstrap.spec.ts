import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { configureDesktopCompileCache } from '../main/platform/app/electron/configure-desktop-compile-cache'

function cachePathFor(userDataDir: string): string {
  const enableCompileCache = vi.fn()
  configureDesktopCompileCache({
    app: {
      commandLine: {
        getSwitchValue: (name: string) => name === 'user-data-dir' ? userDataDir : '',
      },
      getPath: (name: string) => name === 'appData' ? '/home/engineer/AppData' : `/unexpected/${name}`,
    },
    enableCompileCache,
  })
  expect(enableCompileCache).toHaveBeenCalledTimes(1)
  return enableCompileCache.mock.calls[0][0] as string
}

describe('compile cache location at startup', () => {
  it('keeps the cache inside an isolated profile chosen with --user-data-dir', () => {
    expect(cachePathFor('/Users/qa/isolated-profile')).toBe(path.join('/Users/qa/isolated-profile', 'compile-cache'))
  })

  it('resolves a relative --user-data-dir before using it', () => {
    expect(cachePathFor('qa-profile')).toBe(path.resolve('qa-profile', 'compile-cache'))
  })

  it('keeps the edition folder the app uses as its own profile when no profile is chosen', () => {
    expect(cachePathFor('')).toBe(path.join('/home/engineer/AppData', 'BitSentry Desktop', 'compile-cache'))
  })
})
