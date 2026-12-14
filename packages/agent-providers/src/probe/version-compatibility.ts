import type { AgentProviderKey, CliCompatibilityStatus } from '../types.js'

export interface ParsedSemver {
  major: number
  minor: number
  patch: number
  prerelease: string | null
}

export interface CliCompatibilityAssessment {
  status: CliCompatibilityStatus
  warning?: string
  minimumSupportedVersion?: string
  recommendedVersion?: string
}

/**
 * T3 Code Codex CLI compatibility thresholds (from `CodexInstallation.ts`).
 */
export const CODEX_BROKEN_BELOW_VERSION = '0.149.0'
export const CODEX_MIN_SUPPORTED_VERSION = '0.156.0'
export const CODEX_RECOMMENDED_VERSION = '0.159.0'

export function parseSemver(version: string | null | undefined): ParsedSemver | null {
  if (version === null || version === undefined) return null
  const match = /\b(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(version.trim())
  if (match === null) return null
  const major = Number.parseInt(match[1] ?? '', 10)
  const minor = Number.parseInt(match[2] ?? '', 10)
  const patch = Number.parseInt(match[3] ?? '', 10)
  if (Number.isNaN(major) || Number.isNaN(minor) || Number.isNaN(patch)) return null
  return { major, minor, patch, prerelease: match[4] ?? null }
}

export function compareSemver(a: ParsedSemver, b: ParsedSemver): number {
  if (a.major !== b.major) return a.major - b.major
  if (a.minor !== b.minor) return a.minor - b.minor
  if (a.patch !== b.patch) return a.patch - b.patch
  if (a.prerelease === b.prerelease) return 0
  if (a.prerelease === null) return 1
  if (b.prerelease === null) return -1
  return a.prerelease.localeCompare(b.prerelease)
}

function isLessThan(version: ParsedSemver, target: string): boolean {
  const parsedTarget = parseSemver(target)
  if (parsedTarget === null) return false
  return compareSemver(version, parsedTarget) < 0
}

export function checkCliCompatibility(
  provider: AgentProviderKey,
  version: string | null | undefined,
): CliCompatibilityAssessment {
  const parsed = parseSemver(version)
  if (parsed === null) {
    return { status: 'unknown' }
  }

  if (provider === 'codex') {
    if (isLessThan(parsed, CODEX_BROKEN_BELOW_VERSION)) {
      return {
        status: 'broken',
        minimumSupportedVersion: CODEX_MIN_SUPPORTED_VERSION,
        recommendedVersion: CODEX_RECOMMENDED_VERSION,
        warning: `Codex CLI ${version ?? ''} is older than ${CODEX_BROKEN_BELOW_VERSION}; upgrade to ${CODEX_RECOMMENDED_VERSION}+ for full app-server protocol compatibility.`,
      }
    }
    if (isLessThan(parsed, CODEX_MIN_SUPPORTED_VERSION)) {
      return {
        status: 'unsupported',
        minimumSupportedVersion: CODEX_MIN_SUPPORTED_VERSION,
        recommendedVersion: CODEX_RECOMMENDED_VERSION,
        warning: `Codex CLI ${version ?? ''} is below the supported ${CODEX_MIN_SUPPORTED_VERSION} baseline; upgrade to ${CODEX_RECOMMENDED_VERSION}+.`,
      }
    }
    if (isLessThan(parsed, CODEX_RECOMMENDED_VERSION)) {
      return {
        status: 'supported',
        minimumSupportedVersion: CODEX_MIN_SUPPORTED_VERSION,
        recommendedVersion: CODEX_RECOMMENDED_VERSION,
      }
    }
    return {
      status: 'recommended',
      minimumSupportedVersion: CODEX_MIN_SUPPORTED_VERSION,
      recommendedVersion: CODEX_RECOMMENDED_VERSION,
    }
  }

  return { status: 'supported' }
}
