import { stat } from 'node:fs/promises'
import path from 'node:path'
import { agentProviderKeySchema, type AgentProviderKey, type CLIProbeResult } from '../types.js'

const DEFAULT_SUCCESS_TTL_MS = 5 * 60 * 1_000
const DEFAULT_SHIM_TTL_MS = 5 * 60 * 1_000
const DEFAULT_FAILURE_TTL_MS = 60 * 1_000

const LAUNCHER_SHIM_SEGMENTS = [
  '/.volta/',
  '\\volta\\',
  '/.mise/',
  '\\mise\\',
  '/mise/shims/',
  '/.asdf/shims/',
  '/aqua/bin/',
  '\\scoop\\shims\\',
  '/.nodenv/shims/',
  '/.pyenv/shims/',
]

export interface BinaryFingerprint {
  size: number
  mtimeMs: number
  ino: number
}

export interface CachedProviderProbeEntry {
  provider: AgentProviderKey
  configuredBinaryPath: string
  resolvedBinaryPath: string | null
  extraArgsKey: string
  fingerprint: BinaryFingerprint | null
  isLauncherShim: boolean
  probe: CLIProbeResult
  checkedAtMs: number
}

export interface BinaryProbeCacheOptions {
  successTtlMs?: number
  shimTtlMs?: number
  failureTtlMs?: number
  now?: () => number
  statFile?: (filePath: string) => Promise<BinaryFingerprint | null>
}

export function isLauncherShimPath(binaryPath: string | null): boolean {
  if (binaryPath === null || binaryPath === '') return false
  const normalized = binaryPath.toLowerCase()
  const ext = path.extname(normalized)
  if (ext === '.cmd' || ext === '.bat') return true
  return LAUNCHER_SHIM_SEGMENTS.some((segment) => normalized.includes(segment))
}

async function defaultStatFile(filePath: string): Promise<BinaryFingerprint | null> {
  try {
    const info = await stat(filePath)
    return {
      size: info.size,
      mtimeMs: info.mtimeMs,
      ino: info.ino,
    }
  } catch {
    return null
  }
}

function fingerprintsEqual(
  a: BinaryFingerprint | null,
  b: BinaryFingerprint | null,
): boolean {
  if (a === null || b === null) return a === b
  return a.size === b.size && a.mtimeMs === b.mtimeMs && a.ino === b.ino
}

function buildCacheKey(
  provider: AgentProviderKey,
  configuredBinaryPath: string,
  extraArgs?: readonly string[],
): string {
  const argsKey = extraArgs === undefined || extraArgs.length === 0 ? '' : JSON.stringify(extraArgs)
  return `${provider}\u0000${configuredBinaryPath}\u0000${argsKey}`
}

/**
 * Effect-free binary & auth probe cache modeled on T3 Code's
 * `localBinaryProbe.ts` + `managedProvider.ts`:
 * - Keys probes by provider + configured binary path + extra args
 * - Fingerprints the resolved binary via `stat` (`size`, `mtimeMs`, `ino`) so an
 *   in-place upgrade immediately invalidates the cache
 * - Applies a bounded TTL for launcher shims (`volta`, `mise`, `asdf`, `aqua`, `.cmd`)
 *   and for auth freshness (default 5 minutes)
 * - Uses a shorter retry window (default 60 s) on error probes
 * - Single-flights concurrent probes for the same key so parallel turns never
 *   stampede subprocesses.
 */
export class BinaryProbeCache {
  private readonly entries = new Map<string, CachedProviderProbeEntry>()
  private readonly inFlight = new Map<
    string,
    { promise: Promise<CachedProviderProbeEntry>; forced: boolean }
  >()
  private readonly generationByProvider = new Map<AgentProviderKey, number>()
  private readonly successTtlMs: number
  private readonly shimTtlMs: number
  private readonly failureTtlMs: number
  private readonly now: () => number
  private readonly statFile: (filePath: string) => Promise<BinaryFingerprint | null>

  constructor(options: BinaryProbeCacheOptions = {}) {
    this.successTtlMs = options.successTtlMs ?? DEFAULT_SUCCESS_TTL_MS
    this.shimTtlMs = options.shimTtlMs ?? DEFAULT_SHIM_TTL_MS
    this.failureTtlMs = options.failureTtlMs ?? DEFAULT_FAILURE_TTL_MS
    this.now = options.now ?? (() => Date.now())
    this.statFile = options.statFile ?? defaultStatFile
  }

  getCached(
    provider: AgentProviderKey,
    configuredBinaryPath: string,
    extraArgs?: readonly string[],
  ): CachedProviderProbeEntry | undefined {
    const key = buildCacheKey(provider, configuredBinaryPath, extraArgs)
    return this.entries.get(key)
  }

  async isFresh(entry: CachedProviderProbeEntry): Promise<boolean> {
    const ageMs = this.now() - entry.checkedAtMs
    if (entry.probe.status === 'error') {
      return ageMs < this.failureTtlMs
    }

    const shimTtlMs = Math.min(this.successTtlMs, this.shimTtlMs)
    const ttlMs = entry.isLauncherShim ? shimTtlMs : this.successTtlMs
    if (ageMs >= ttlMs) {
      return false
    }

    if (entry.resolvedBinaryPath !== null && entry.fingerprint !== null) {
      const current = await this.statFile(entry.resolvedBinaryPath)
      if (!fingerprintsEqual(current, entry.fingerprint)) {
        return false
      }
    }

    return true
  }

  /**
   * Returns a cached probe if fresh & binary fingerprint still matches; otherwise
   * runs `compute` with single-flight deduplication and caches the result.
   * When `forceRefresh` is true, bypasses the cache (used by explicit Probe / Doctor).
   */
  async getOrProbe(params: {
    provider: AgentProviderKey
    configuredBinaryPath: string
    extraArgs?: readonly string[]
    forceRefresh?: boolean
    retryOnError?: boolean
    compute: () => Promise<{ resolvedBinaryPath: string | null; probe: CLIProbeResult }>
  }): Promise<{ entry: CachedProviderProbeEntry; fromCache: boolean }> {
    const key = buildCacheKey(params.provider, params.configuredBinaryPath, params.extraArgs)

    if (params.forceRefresh !== true) {
      const existing = this.entries.get(key)
      if (existing !== undefined) {
        const allowReuse = existing.probe.status !== 'error' || params.retryOnError !== true
        if (allowReuse && (await this.isFresh(existing))) {
          return { entry: existing, fromCache: true }
        }
      }
    }

    const forceRefresh = params.forceRefresh === true
    const active = this.inFlight.get(key)
    if (active !== undefined && (!forceRefresh || active.forced)) {
      const entry = await active.promise
      return { entry, fromCache: false }
    }

    const hasExtraArgs = params.extraArgs !== undefined && params.extraArgs.length > 0
    const extraArgsKey = hasExtraArgs ? JSON.stringify(params.extraArgs) : ''
    const startGeneration = this.generationByProvider.get(params.provider) ?? 0

    const pending = (async (): Promise<CachedProviderProbeEntry> => {
      const { resolvedBinaryPath, probe } = await params.compute()
      const fingerprint =
        resolvedBinaryPath === null ? null : await this.statFile(resolvedBinaryPath)
      const entry: CachedProviderProbeEntry = {
        provider: params.provider,
        configuredBinaryPath: params.configuredBinaryPath,
        resolvedBinaryPath,
        extraArgsKey,
        fingerprint,
        isLauncherShim: isLauncherShimPath(resolvedBinaryPath),
        probe,
        checkedAtMs: this.now(),
      }
      // Do not write back stale probe results if the provider was invalidated while in flight.
      if ((this.generationByProvider.get(params.provider) ?? 0) === startGeneration) {
        this.entries.set(key, entry)
      }
      return entry
    })()

    const flightRecord = { promise: pending, forced: forceRefresh }
    this.inFlight.set(key, flightRecord)
    try {
      const entry = await pending
      return { entry, fromCache: false }
    } finally {
      if (this.inFlight.get(key) === flightRecord) {
        this.inFlight.delete(key)
      }
    }
  }

  invalidateProvider(provider: AgentProviderKey): void {
    this.generationByProvider.set(provider, (this.generationByProvider.get(provider) ?? 0) + 1)
    const prefix = `${provider}\u0000`
    for (const key of this.entries.keys()) {
      if (key.startsWith(prefix)) {
        this.entries.delete(key)
      }
    }
    for (const key of this.inFlight.keys()) {
      if (key.startsWith(prefix)) {
        this.inFlight.delete(key)
      }
    }
  }

  clear(): void {
    for (const provider of agentProviderKeySchema.options) {
      this.generationByProvider.set(provider, (this.generationByProvider.get(provider) ?? 0) + 1)
    }
    this.entries.clear()
    this.inFlight.clear()
  }
}
