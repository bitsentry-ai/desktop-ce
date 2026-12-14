import { describe, expect, it, vi } from 'vitest'
import {
  BinaryProbeCache,
  checkCliCompatibility,
  isLauncherShimPath,
  type BinaryFingerprint,
} from '@bitsentry-ce/agent-providers/probe'
import {
  CodingAgentsProviderService,
  type CodingAgentsSettingsStore,
} from '@bitsentry-ce/coding-agents/coding-agents-provider.service'

describe('BinaryProbeCache and compatibility checks', () => {
  it('caches probes by binary fingerprint and invalidates immediately when the binary changes on disk', async () => {
    let nowMs = 1_000
    let fingerprint: BinaryFingerprint = { size: 100, mtimeMs: 500, ino: 1 }
    const cache = new BinaryProbeCache({
      now: () => nowMs,
      statFile: () => Promise.resolve(fingerprint),
      successTtlMs: 300_000,
    })

    const compute = vi.fn(() =>
      Promise.resolve({
        resolvedBinaryPath: '/usr/local/bin/codex',
        probe: {
          installed: true,
          version: '0.159.0',
          auth: { status: 'authenticated' as const },
          status: 'ready' as const,
        },
      }),
    )

    const first = await cache.getOrProbe({
      provider: 'codex',
      configuredBinaryPath: 'codex',
      compute,
    })
    expect(first.fromCache).toBe(false)
    expect(compute).toHaveBeenCalledTimes(1)

    nowMs += 10_000
    const second = await cache.getOrProbe({
      provider: 'codex',
      configuredBinaryPath: 'codex',
      compute,
    })
    expect(second.fromCache).toBe(true)
    expect(compute).toHaveBeenCalledTimes(1)

    // In-place binary upgrade changes stat mtime/size -> immediate cache invalidation.
    fingerprint = { size: 104, mtimeMs: 999, ino: 1 }
    const third = await cache.getOrProbe({
      provider: 'codex',
      configuredBinaryPath: 'codex',
      compute,
    })
    expect(third.fromCache).toBe(false)
    expect(compute).toHaveBeenCalledTimes(2)
  })

  it('single-flights concurrent probes and detects launcher shims', async () => {
    expect(isLauncherShimPath('/Users/dev/.volta/bin/claude')).toBe(true)
    expect(isLauncherShimPath('/Users/dev/.mise/shims/codex')).toBe(true)
    expect(isLauncherShimPath('C:\\Users\\dev\\AppData\\Roaming\\npm\\claude.cmd')).toBe(true)
    expect(isLauncherShimPath('/opt/homebrew/bin/codex')).toBe(false)

    const cache = new BinaryProbeCache({ statFile: () => Promise.resolve(null) })
    let releaseProbe: (() => void) | undefined
    const compute = vi.fn(
      () =>
        new Promise<{
          resolvedBinaryPath: string
          probe: { installed: true; version: string; auth: { status: 'authenticated' }; status: 'ready' }
        }>((resolve) => {
          releaseProbe = () =>
            resolve({
              resolvedBinaryPath: '/opt/homebrew/bin/claude',
              probe: {
                installed: true,
                version: '2.1.150',
                auth: { status: 'authenticated' },
                status: 'ready',
              },
            })
        }),
    )

    const p1 = cache.getOrProbe({ provider: 'claude_code', configuredBinaryPath: 'claude', compute })
    const p2 = cache.getOrProbe({ provider: 'claude_code', configuredBinaryPath: 'claude', compute })
    releaseProbe?.()
    const [r1, r2] = await Promise.all([p1, p2])
    expect(compute).toHaveBeenCalledTimes(1)
    expect(r1.entry.probe.version).toBe('2.1.150')
    expect(r2.entry.probe.version).toBe('2.1.150')
  })

  it('evaluates Codex CLI compatibility thresholds matching T3 Code', () => {
    expect(checkCliCompatibility('codex', '0.148.0').status).toBe('broken')
    expect(checkCliCompatibility('codex', '0.155.0').status).toBe('unsupported')
    expect(checkCliCompatibility('codex', '0.156.0').status).toBe('supported')
    expect(checkCliCompatibility('codex', '0.159.0').status).toBe('recommended')
    expect(checkCliCompatibility('codex', null).status).toBe('unknown')
  })

  it('avoids redundant per-turn detect, probe, and SQLite settings writes in CodingAgentsProviderService', async () => {
    const upsert = vi.fn().mockResolvedValue(null)
    const db: CodingAgentsSettingsStore = {
      setting: {
        findUnique: vi.fn().mockResolvedValue(null),
        upsert,
      },
    }
    const detectBinary = vi.fn().mockResolvedValue('/opt/homebrew/bin/codex')
    const probeCodex = vi.fn().mockResolvedValue({
      installed: true,
      version: '0.159.0',
      auth: { status: 'authenticated' as const },
      status: 'ready' as const,
    })
    const executeCodex = vi.fn().mockResolvedValue({ output: 'ok' })

    const service = new CodingAgentsProviderService(db, {
      detectBinary,
      probeCodex,
      executeCodex,
      executeOpenCode: vi.fn(),
      reportError: vi.fn(),
    })

    await service.saveSettings({ codex: { enabled: true, binaryPath: 'codex' } })
    upsert.mockClear()

    // First turn probes & persists once.
    await service.execute('codex', 'turn 1', new AbortController())
    expect(detectBinary).toHaveBeenCalledTimes(1)
    expect(probeCodex).toHaveBeenCalledTimes(1)
    expect(upsert).toHaveBeenCalledTimes(1)

    // Subsequent turns hit BinaryProbeCache -> zero extra detect/probe calls and zero DB writes.
    await service.execute('codex', 'turn 2', new AbortController())
    await service.execute('codex', 'turn 3', new AbortController())
    expect(detectBinary).toHaveBeenCalledTimes(1)
    expect(probeCodex).toHaveBeenCalledTimes(1)
    expect(upsert).toHaveBeenCalledTimes(1)

    // Explicit probe() bypasses cache and re-probes.
    await service.probe('codex')
    expect(probeCodex).toHaveBeenCalledTimes(2)
  })

  it('prevents invalidated in-flight probes from writing back stale entries and lets forceRefresh bypass non-forced flights', async () => {
    const cache = new BinaryProbeCache({ statFile: () => Promise.resolve(null) })
    let finishFirst: (() => void) | undefined
    let callCount = 0
    const compute = vi.fn(() => {
      callCount += 1
      const currentCall = callCount
      if (currentCall === 1) {
        return new Promise<{
          resolvedBinaryPath: string
          probe: { installed: true; version: string; auth: { status: 'authenticated' }; status: 'ready' }
        }>((resolve) => {
          finishFirst = () =>
            resolve({
              resolvedBinaryPath: '/usr/local/bin/codex',
              probe: {
                installed: true,
                version: '0.156.0',
                auth: { status: 'authenticated' },
                status: 'ready',
              },
            })
        })
      }
      return Promise.resolve({
        resolvedBinaryPath: '/usr/local/bin/codex',
        probe: {
          installed: true,
          version: '0.159.0',
          auth: { status: 'authenticated' as const },
          status: 'ready' as const,
        },
      })
    })

    const slowProbe = cache.getOrProbe({
      provider: 'codex',
      configuredBinaryPath: 'codex',
      compute,
    })

    // `forceRefresh: true` does not coalesce onto a non-forced in-flight probe.
    const forcedResult = await cache.getOrProbe({
      provider: 'codex',
      configuredBinaryPath: 'codex',
      forceRefresh: true,
      compute,
    })
    expect(compute).toHaveBeenCalledTimes(2)
    expect(forcedResult.entry.probe.version).toBe('0.159.0')

    // Invalidating while the earlier slow probe is still in flight prevents it from overwriting the cache.
    cache.invalidateProvider('codex')
    finishFirst?.()
    await slowProbe
    expect(cache.getCached('codex', 'codex')).toBeUndefined()
  })
})
