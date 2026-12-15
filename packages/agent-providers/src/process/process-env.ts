import { existsSync, readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { getEnvValue } from './windows-cmd.js'

const PREFERRED_NODE_MAJOR = 22

export const SAFE_CODING_AGENT_ENVIRONMENT_KEYS = new Set([
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'PATH',
  'NVM_DIR',
  'LANG',
  'TERM',
  'COLORTERM',
  'TMP',
  'TEMP',
  'TMPDIR',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'XDG_DATA_HOME',
  'APPDATA',
  'LOCALAPPDATA',
  'PROGRAMDATA',
  'SYSTEMROOT',
  'COMSPEC',
  'WINDIR',
])

const CLAUDE_CODE_SUBSCRIPTION_STRIP_KEYS = new Set<string>([
  // API/cloud billing vars that would hijack a logged-in subscription.
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_CUSTOM_HEADERS',
  'ANTHROPIC_FOUNDRY_API_KEY',
  'ANTHROPIC_UNIX_SOCKET',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_USE_ANTHROPIC_AWS',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDE_CODE_USE_MANTLE',
  'CLAUDE_CODE_USE_VERTEX',
  // Host Claude Code session vars (T3 Code Drivers/ClaudeHome.ts parity).
  'CLAUDECODE',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_HOST_SESSION_ID',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_SESSION_ATTENDED',
  'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN',
  'CLAUDE_CODE_EXECPATH',
  'CLAUDE_CODE_DESKTOP_APP_VERSION',
  'CLAUDE_EFFORT',
  'CLAUDE_PID',
  'CLAUDE_AGENT_SDK_VERSION',
  'ELECTRON_RUN_AS_NODE',
])

export function createSafeCodingAgentEnvironment(
  baseEnv: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(baseEnv)) {
    if (SAFE_CODING_AGENT_ENVIRONMENT_KEYS.has(key.toUpperCase())) {
      env[key] = value
    }
  }
  return env
}

function parseVersionPart(part: string): number {
  const parsed = Number.parseInt(part, 10)
  return Number.isNaN(parsed) ? 0 : parsed
}

function parseNodeMajor(version: string): number | null {
  const match = /^v?(\d+)\./.exec(version.trim())
  if (match === null) return null
  return Number.parseInt(match[1], 10)
}

function compareNodeVersions(left: string, right: string): number {
  const leftParts = left.replace(/^v/, '').split('.').map(parseVersionPart)
  const rightParts = right.replace(/^v/, '').split('.').map(parseVersionPart)
  const maxLength = Math.max(leftParts.length, rightParts.length)

  for (let index = 0; index < maxLength; index += 1) {
    const leftNumber = leftParts[index] ?? 0
    const rightNumber = rightParts[index] ?? 0
    const diff = leftNumber - rightNumber
    if (diff !== 0) return diff
  }

  return 0
}

function resolveNvmDir(baseEnv: NodeJS.ProcessEnv): string | undefined {
  let nvmDir = baseEnv.NVM_DIR?.trim()
  if ((nvmDir === undefined || nvmDir === '') && baseEnv.HOME !== undefined && baseEnv.HOME !== '') {
    nvmDir = path.join(baseEnv.HOME, '.nvm')
  }

  if (nvmDir === undefined || nvmDir === '') {
    return undefined
  }

  return nvmDir
}

function resolveAliasNode22BinDir(nvmDir: string, versionsDir: string): string | undefined {
  const aliasDefaultPath = path.join(nvmDir, 'alias', 'default')
  if (!existsSync(aliasDefaultPath)) {
    return undefined
  }

  const aliasVersion = readFileSync(aliasDefaultPath, 'utf8').trim()
  if (parseNodeMajor(aliasVersion) !== PREFERRED_NODE_MAJOR) {
    return undefined
  }

  const versionDir = aliasVersion.startsWith('v') ? aliasVersion : `v${aliasVersion}`
  const aliasBinDir = path.join(versionsDir, versionDir, 'bin')
  return existsSync(aliasBinDir) ? aliasBinDir : undefined
}

function resolveLatestNode22BinDir(versionsDir: string): string | undefined {
  const candidates = readdirSync(versionsDir)
    .filter((entry) => parseNodeMajor(entry) === PREFERRED_NODE_MAJOR)
    .sort(compareNodeVersions)

  const latest = candidates.at(-1)
  if (latest === undefined) return undefined

  const binDir = path.join(versionsDir, latest, 'bin')
  return existsSync(binDir) ? binDir : undefined
}

function resolvePreferredNode22BinDir(baseEnv: NodeJS.ProcessEnv): string | undefined {
  const nvmDir = resolveNvmDir(baseEnv)
  if (nvmDir === undefined) return undefined

  const versionsDir = path.join(nvmDir, 'versions', 'node')
  if (!existsSync(versionsDir)) return undefined

  return resolveAliasNode22BinDir(nvmDir, versionsDir) ?? resolveLatestNode22BinDir(versionsDir)
}

function getPathVariableKeys(baseEnv: NodeJS.ProcessEnv): string[] {
  return Object.keys(baseEnv).filter((key) => key.toLowerCase() === 'path')
}

export function createCodingAgentsProcessEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env = createSafeCodingAgentEnvironment(baseEnv)
  const preferredNode22BinDir = resolvePreferredNode22BinDir(baseEnv)
  if (preferredNode22BinDir === undefined || preferredNode22BinDir === '') {
    return env
  }

  const pathVariableKeys = getPathVariableKeys(baseEnv)
  const currentPathValue = pathVariableKeys
    .map((key) => baseEnv[key])
    .find((value): value is string => typeof value === 'string' && value.length > 0)

  const pathEntries = (currentPathValue ?? '')
    .split(path.delimiter)
    .filter((entry) => entry !== '' && entry !== preferredNode22BinDir)

  const nextPathValue = [preferredNode22BinDir, ...pathEntries].join(path.delimiter)

  if (pathVariableKeys.length === 0) {
    env.PATH = nextPathValue
    return env
  }

  for (const key of pathVariableKeys) {
    env[key] = nextPathValue
  }

  return env
}

const AGENT_HOME_KEYS = ['CLAUDE_CONFIG_DIR', 'CODEX_HOME'] as const

/**
 * Copies `CLAUDE_CONFIG_DIR` and `CODEX_HOME` from `source` into `env`, so a
 * CLI started with `env` reads the same account and history as the user's
 * terminal. On Windows their names match in any case. Returns `env`.
 */
export function withAgentHomeEnv(
  env: NodeJS.ProcessEnv,
  source: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  for (const key of AGENT_HOME_KEYS) {
    const value = (platform === 'win32' ? getEnvValue(source, key) : source[key])?.trim()
    if (value !== undefined && value !== '') env[key] = value
  }
  return env
}

export interface ClaudeCodeSubscriptionEnvOptions {
  /** Optional `CLAUDE_AGENT_SDK_CLIENT_APP` header value. Pass `null` to omit. */
  clientApp?: string | null
  /** Optional `CLAUDE_CODE_ENTRYPOINT` value. */
  entrypoint?: string
}

export function createClaudeCodeSubscriptionEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  options: ClaudeCodeSubscriptionEnvOptions = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(createCodingAgentsProcessEnv(baseEnv))) {
    if (!CLAUDE_CODE_SUBSCRIPTION_STRIP_KEYS.has(key)) {
      env[key] = value
    }
  }

  if (options.clientApp !== undefined && options.clientApp !== null && options.clientApp !== '') {
    env.CLAUDE_AGENT_SDK_CLIENT_APP = options.clientApp
  }

  if (options.entrypoint !== undefined && options.entrypoint !== '') {
    env.CLAUDE_CODE_ENTRYPOINT = options.entrypoint
  }

  return env
}
