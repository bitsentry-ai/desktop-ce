import type { ChildProcess } from 'child_process'
import readline from 'readline'
import { constants } from 'fs/promises'
import path from 'path'
import { createIsolatedAntigravityHome } from '../antigravity/create-isolated-antigravity-home.js'
import { agentProvidersLogger as log } from '../logger.js'
import { getAgentProcessRuntime } from '../process/process-runtime.js'
import { terminateProcessTree } from '../process/local-process.js'
import {
  createClaudeCodeSubscriptionEnv,
  createCodingAgentsProcessEnv,
  withAgentHomeEnv,
} from '../process/process-env.js'
import { sanitizeStderrTail } from '../process/stderr.js'
import {
  buildWindowsCmdCommandLine,
  getEnvValue,
  getWindowsCmdExecutable,
  isWindowsCmdShim,
} from '../process/windows-cmd.js'
import {
  asRecord,
  getErrorMessage,
  type AgentProviderKey,
  type CLIProbeErrorKind,
  type CLIProbeResult,
  type JsonObject,
} from '../types.js'
import { resolveOpenCodeWindowsBinary, type CommandInvocation } from './binary-resolution.js'
import { checkCliCompatibility } from './version-compatibility.js'

const WINDOWS_PREFERRED_PATHEXT = ['.cmd', '.exe', '.bat']
const PROBE_MAX_BUFFER_BYTES = 8 * 1024 * 1024 // 8 MiB output cap (matches T3 Code snapshotProbe).

export type ProbeProvider = AgentProviderKey

const PROVIDER_BINARY_NAMES: Record<ProbeProvider, string> = {
  claude_code: 'claude',
  codex: 'codex',
  opencode: 'opencode',
  antigravity: 'agy',
}

const CLAUDE_UNAUTHENTICATED_MARKERS = [
  'not logged in',
  'login required',
  'run `claude login`',
  'run claude login',
  'unauthenticated',
  'authentication required',
  'not authenticated',
]

const OPEN_CODE_UNAUTHENTICATED_MARKERS = [
  'not logged in',
  'not authenticated',
  'no authenticated',
  'login required',
]

const OPEN_CODE_AUTHENTICATED_PATTERN =
  /authenticated|logged in|api key|oauth|anthropic|openai|openrouter|google|gemini/i

const ANTIGRAVITY_UNAUTHENTICATED_MARKERS = ['not signed in', 'not logged in', "run 'agy login'"]

const PROBE_TIMEOUT_MS = 5_000
const CODEX_PROBE_TIMEOUT_MS = 20_000
const ANTIGRAVITY_ACP_PROBE_TIMEOUT_MS = 10_000
const OPENCODE_VERSION_TIMEOUT_MS = 10_000

export interface ProbeClientInfo {
  name: string
  title?: string
  version: string
}

const DEFAULT_PROBE_CLIENT_INFO: ProbeClientInfo = {
  name: 'bitsentry_desktop',
  title: 'BitSentry Desktop',
  version: '0.1.0',
}

export interface ResolvedProviderBinary {
  resolvedPath: string
  version: string | null
}

class CLIProbeError extends Error {
  constructor(
    message: string,
    readonly kind: CLIProbeErrorKind,
    readonly code: unknown = null,
    readonly stdout = '',
    readonly stderr = '',
    readonly exitCode: number | null = null,
  ) {
    super(message)
    this.name = 'CLIProbeError'
  }
}

function toProbeError(error: unknown, fallbackKind: CLIProbeErrorKind): CLIProbeError {
  if (error instanceof CLIProbeError) return error
  if (error instanceof Error) return new CLIProbeError(error.message, fallbackKind)
  return new CLIProbeError(String(error), fallbackKind)
}

function parseJsonRecord(value: string): JsonObject | undefined {
  const parsed: unknown = JSON.parse(value)
  return asRecord(parsed)
}

function includesAny(value: string, markers: readonly string[]): boolean {
  return markers.some((marker) => value.includes(marker))
}

function getPlatformPath(): typeof path.win32 {
  if (process.platform === 'win32') return path.win32
  return path.posix
}

function getHomeDir(env: NodeJS.ProcessEnv): string | undefined {
  if (process.platform === 'win32') {
    return getEnvValue(env, 'USERPROFILE') ?? getEnvValue(env, 'HOME')
  }
  return getEnvValue(env, 'HOME')
}

function expandHomeDir(inputPath: string, env: NodeJS.ProcessEnv = process.env): string {
  const homeDir = getHomeDir(env)
  if (inputPath === '~') return homeDir ?? inputPath
  if (inputPath.startsWith('~/') || inputPath.startsWith('~\\')) {
    return getPlatformPath().join(homeDir ?? '~', inputPath.slice(2))
  }
  return inputPath
}

function hasRelativeBinaryPrefix(binaryPath: string): boolean {
  return (
    binaryPath.startsWith('./') ||
    binaryPath.startsWith('../') ||
    binaryPath.startsWith('~/') ||
    binaryPath.startsWith('.\\') ||
    binaryPath.startsWith('..\\')
  )
}

function hasPathSeparator(binaryPath: string): boolean {
  if (binaryPath.includes(path.sep)) return true
  if (path.sep !== '/' && binaryPath.includes('/')) return true
  return path.sep !== '\\' && binaryPath.includes('\\')
}

function isExplicitBinaryPath(binaryPath: string): boolean {
  if (getPlatformPath().isAbsolute(binaryPath)) return true
  if (hasRelativeBinaryPrefix(binaryPath)) return true
  return hasPathSeparator(binaryPath)
}

function uniqueValues(values: Array<string | null | undefined>): string[] {
  const seen = new Set<string>()
  const unique: string[] = []
  for (const value of values) {
    if (value === null || value === undefined || value === '') continue
    if (seen.has(value)) continue
    seen.add(value)
    unique.push(value)
  }
  return unique
}

interface ProbeErrorDetails {
  kind: CLIProbeErrorKind
  code: unknown
  message: string
  exitCode: number | null
  stderr: string
}

function describeProbeError(error: unknown): ProbeErrorDetails {
  const probeError = toProbeError(error, 'not_executable')
  return {
    kind: probeError.kind,
    code: probeError.code,
    message: probeError.message,
    exitCode: probeError.exitCode,
    stderr: probeError.stderr.slice(0, 1_000),
  }
}

function getWindowsPathext(env: NodeJS.ProcessEnv = process.env): string[] {
  const configured = getEnvValue(env, 'PATHEXT') ?? '.COM;.EXE;.BAT;.CMD'
  const parsed = configured
    .split(';')
    .map((extension) => extension.trim().toLowerCase())
    .filter((extension) => extension !== '')
    .map((extension) => (extension.startsWith('.') ? extension : `.${extension}`))

  return uniqueValues([...WINDOWS_PREFERRED_PATHEXT, ...parsed])
}

function hasWindowsExecutableExtension(binaryPath: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const extension = path.win32.extname(binaryPath).toLowerCase()
  if (extension === '') return false
  return getWindowsPathext(env).includes(extension)
}

function expandWindowsPathextCandidates(binaryPath: string, env: NodeJS.ProcessEnv = process.env): string[] {
  if (process.platform !== 'win32' || path.win32.extname(binaryPath) !== '') {
    return [binaryPath]
  }
  return uniqueValues([
    ...getWindowsPathext(env).map((extension) => `${binaryPath}${extension}`),
    binaryPath,
  ])
}

async function resolveExplicitBinaryCandidates(
  binaryPath: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string[]> {
  const candidates =
    process.platform === 'win32' ? expandWindowsPathextCandidates(binaryPath, env) : [binaryPath]
  const accessible: string[] = []

  for (const candidate of candidates) {
    try {
      await getAgentProcessRuntime().access(candidate, constants.X_OK)
      accessible.push(candidate)
    } catch {
      // Try next candidate.
    }
  }

  return accessible
}

async function resolveBinaryCandidates(
  binaryPath: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string[]> {
  const trimmed = binaryPath.trim()
  if (trimmed === '') return []

  const expanded = expandHomeDir(trimmed, env)
  if (isExplicitBinaryPath(expanded)) {
    return resolveExplicitBinaryCandidates(expanded, env)
  }

  const resolverCommand = process.platform === 'win32' ? 'where' : 'which'
  try {
    const result = await runProbeCommand(resolverCommand, [expanded], PROBE_TIMEOUT_MS, env)
    return uniqueValues(
      `${result.stdout}\n${result.stderr}`
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0),
    )
  } catch {
    return []
  }
}

function addUnixFallbackCandidates(
  candidates: string[],
  binaryName: string,
  env: NodeJS.ProcessEnv,
): void {
  if (process.platform === 'win32') return

  const platformPath = getPlatformPath()
  const homeDir = getHomeDir(env)
  candidates.push(`/opt/homebrew/bin/${binaryName}`, `/usr/local/bin/${binaryName}`)
  if (homeDir !== undefined) {
    candidates.push(
      platformPath.join(homeDir, '.local', 'bin', binaryName),
      platformPath.join(homeDir, '.cargo', 'bin', binaryName),
    )
  }
}

function addWindowsAppDataCandidates(
  candidates: string[],
  binaryName: string,
  env: NodeJS.ProcessEnv,
): void {
  const appData = getEnvValue(env, 'APPDATA')
  if (appData === undefined) return
  const npmBin = path.win32.join(appData, 'npm')
  if (binaryName === 'opencode') {
    candidates.push(path.win32.join(npmBin, 'node_modules', 'opencode-ai', 'bin', 'opencode.exe'))
  }
  candidates.push(path.win32.join(npmBin, `${binaryName}.cmd`), path.win32.join(npmBin, binaryName))
}

function addWindowsLocalAppDataCandidates(
  candidates: string[],
  binaryName: string,
  env: NodeJS.ProcessEnv,
): void {
  const localAppData = getEnvValue(env, 'LOCALAPPDATA')
  if (localAppData === undefined) return
  candidates.push(
    path.win32.join(localAppData, 'pnpm', `${binaryName}.cmd`),
    path.win32.join(localAppData, 'pnpm', binaryName),
    path.win32.join(localAppData, 'Volta', 'bin', `${binaryName}.exe`),
    path.win32.join(localAppData, 'Volta', 'bin', `${binaryName}.cmd`),
  )
}

function addWindowsUserProfileCandidates(
  candidates: string[],
  binaryName: string,
  env: NodeJS.ProcessEnv,
): void {
  const userProfile = getEnvValue(env, 'USERPROFILE')
  if (userProfile === undefined) return
  candidates.push(
    path.win32.join(userProfile, '.bun', 'bin', `${binaryName}.exe`),
    path.win32.join(userProfile, '.bun', 'bin', binaryName),
    path.win32.join(userProfile, 'scoop', 'shims', `${binaryName}.exe`),
    path.win32.join(userProfile, 'scoop', 'shims', `${binaryName}.cmd`),
  )
}

function addWindowsFallbackCandidates(
  candidates: string[],
  binaryName: string,
  env: NodeJS.ProcessEnv,
): void {
  if (process.platform !== 'win32') return
  addWindowsAppDataCandidates(candidates, binaryName, env)
  addWindowsLocalAppDataCandidates(candidates, binaryName, env)
  addWindowsUserProfileCandidates(candidates, binaryName, env)
}

function addNpmPrefixCandidate(
  candidates: string[],
  binaryName: string,
  env: NodeJS.ProcessEnv,
): void {
  const npmPrefix = getEnvValue(env, 'npm_config_prefix')
  if (npmPrefix === undefined) return
  if (process.platform === 'win32') {
    candidates.push(path.win32.join(npmPrefix, `${binaryName}.cmd`))
    return
  }
  candidates.push(path.posix.join(npmPrefix, 'bin', binaryName))
}

function getFallbackBinaryCandidates(
  binaryName: string,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const candidates = [binaryName]
  addUnixFallbackCandidates(candidates, binaryName, env)
  addWindowsFallbackCandidates(candidates, binaryName, env)
  addNpmPrefixCandidate(candidates, binaryName, env)
  return uniqueValues(candidates)
}

async function listWindowsSubdirectories(root: string): Promise<string[]> {
  try {
    const entries = await getAgentProcessRuntime().readdir(root, { withFileTypes: true })
    return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'ENOENT') {
      log.info('[local-ai] Skipping Windows CLI directory scan', { root, code: code ?? null })
    }
    return []
  }
}

async function getWinGetPackageCandidates(
  root: string,
  packagePrefix: string,
  executableName: string,
): Promise<string[]> {
  const prefix = packagePrefix.toLowerCase()
  const packageDirs = await listWindowsSubdirectories(root)
  return packageDirs
    .filter((dir) => dir.toLowerCase().startsWith(prefix))
    .map((dir) => path.win32.join(root, dir, executableName))
}

async function getWindowsAppsCodexCandidates(): Promise<string[]> {
  const root = 'C:\\Program Files\\WindowsApps'
  const packageDirs = await listWindowsSubdirectories(root)
  return packageDirs
    .filter((dir) => dir.toLowerCase().startsWith('openai.codex_'))
    .map((dir) => path.win32.join(root, dir, 'app', 'resources', 'codex.exe'))
}

async function getProviderKnownWindowsCandidates(
  provider: ProbeProvider,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string[]> {
  if (process.platform !== 'win32') return []

  const localAppData = getEnvValue(env, 'LOCALAPPDATA')
  if (provider === 'codex') {
    const candidates = await getWindowsAppsCodexCandidates()
    if (localAppData !== undefined) {
      candidates.push(
        path.win32.join(localAppData, 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe'),
        path.win32.join(localAppData, 'Microsoft', 'WindowsApps', 'codex.exe'),
      )
    }
    return uniqueValues(candidates)
  }

  if (localAppData === undefined) return []
  const winGetRoot = path.win32.join(localAppData, 'Microsoft', 'WinGet', 'Packages')
  if (provider === 'claude_code') {
    return getWinGetPackageCandidates(winGetRoot, 'Anthropic.ClaudeCode_', 'claude.exe')
  }
  if (provider === 'antigravity') {
    return []
  }
  return getWinGetPackageCandidates(winGetRoot, 'SST.opencode_', 'opencode.exe')
}

function createProbeEnv(env?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const source = env ?? process.env
  const base = withAgentHomeEnv(createCodingAgentsProcessEnv(source), source)
  // Prevent mise shims from downloading runtimes during passive probes (T3 Code snapshotProbe).
  if (base.MISE_OFFLINE === undefined) {
    base.MISE_OFFLINE = '1'
  }
  return base
}

function createWindowsCmdInvocation(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): CommandInvocation {
  return {
    command: getWindowsCmdExecutable(env),
    args: ['/d', '/s', '/c', buildWindowsCmdCommandLine(command, args)],
  }
}

function shouldRetryWithWindowsShell(command: string, error: unknown): boolean {
  if (process.platform !== 'win32') return false
  if (isExplicitBinaryPath(command)) return false
  if (hasWindowsExecutableExtension(command)) return false
  const probeError = toProbeError(error, 'not_executable')
  const code = probeError.code ?? probeError.kind
  return code === 'ENOENT' || code === 'EACCES' || code === 'not_installed' || code === 'not_executable'
}

function getErrnoProbeError(
  displayCommand: string,
  errno: string | number | undefined,
): CLIProbeError | undefined {
  if (errno === 'ENOENT') {
    return new CLIProbeError(`${displayCommand} not found on PATH`, 'not_installed', errno)
  }
  if (errno === 'EACCES') {
    return new CLIProbeError(`${displayCommand} is not executable`, 'not_executable', errno)
  }
  return undefined
}

function getCommandProbeError(
  error: Error | null,
  childExitCode: number | null,
  displayCommand: string,
  timeoutMs: number,
  stdout: string,
  stderr: string,
): CLIProbeError | undefined {
  if (error === null) return undefined

  const errno = (error as NodeJS.ErrnoException).code
  const exitCode = typeof errno === 'number' ? errno : childExitCode
  const errnoError = getErrnoProbeError(displayCommand, errno)
  if (errnoError !== undefined) return errnoError

  if ('killed' in error && error.killed === true) {
    return new CLIProbeError(`${displayCommand} timed out after ${String(timeoutMs)}ms`, 'timed_out', errno)
  }
  if (exitCode !== null && exitCode !== 0) {
    return new CLIProbeError(
      `${displayCommand} exited with code ${String(exitCode)}`,
      'not_executable',
      errno,
      stdout,
      stderr,
      exitCode,
    )
  }
  return undefined
}

function runCommandInvocation(
  command: string,
  args: string[],
  timeoutMs: number,
  env: NodeJS.ProcessEnv,
  displayCommand: string,
): Promise<{ stdout: string; stderr: string; exitCode: number | null }> {
  return new Promise((resolve, reject) => {
    const child = getAgentProcessRuntime().execFile(
      command,
      args,
      { timeout: timeoutMs, env, maxBuffer: PROBE_MAX_BUFFER_BYTES },
      (error, stdout, stderr) => {
        const probeError = getCommandProbeError(error, child.exitCode, displayCommand, timeoutMs, stdout, stderr)
        if (probeError !== undefined) {
          reject(probeError)
          return
        }
        resolve({ stdout, stderr, exitCode: child.exitCode })
      },
    )
  })
}

function runProbeCommand(
  command: string,
  args: string[],
  timeoutMs: number,
  env?: NodeJS.ProcessEnv,
): Promise<{ stdout: string; stderr: string; exitCode: number | null }> {
  const commandEnv = createProbeEnv(env)
  const shouldUseWindowsCmd = process.platform === 'win32' && isWindowsCmdShim(command)
  let initial: CommandInvocation = { command, args }
  if (shouldUseWindowsCmd) initial = createWindowsCmdInvocation(command, args, commandEnv)

  return runCommandInvocation(initial.command, initial.args, timeoutMs, commandEnv, command).catch(
    (error: unknown) => {
      if (!shouldRetryWithWindowsShell(command, error)) throw error
      const retry = createWindowsCmdInvocation(command, args, commandEnv)
      return runCommandInvocation(retry.command, retry.args, timeoutMs, commandEnv, command)
    },
  )
}

function isVersionCharacter(value: string | undefined): boolean {
  return (
    value !== undefined &&
    ((value >= 'a' && value <= 'z') ||
      (value >= 'A' && value <= 'Z') ||
      (value >= '0' && value <= '9') ||
      value === '_' ||
      value === '.' ||
      value === '-')
  )
}

export function parseVersion(output: string): string | null {
  const trimmed = output.trim()
  for (let start = 0; start < trimmed.length; start += 1) {
    if (trimmed[start] < '0' || trimmed[start] > '9') continue
    let cursor = start
    while (trimmed[cursor] >= '0' && trimmed[cursor] <= '9') cursor += 1
    if (trimmed[cursor] !== '.' || trimmed[cursor + 1] < '0' || trimmed[cursor + 1] > '9') {
      continue
    }
    cursor += 1
    while (trimmed[cursor] >= '0' && trimmed[cursor] <= '9') cursor += 1
    while (isVersionCharacter(trimmed[cursor])) cursor += 1
    return trimmed.slice(start, cursor)
  }
  return trimmed === '' ? null : trimmed
}

function versionOutput(result: { stdout: string; stderr: string }): string {
  return result.stdout === '' ? result.stderr : result.stdout
}

/**
 * Resolves a provider binary AND captures its `--version` string in a single
 * subprocess spawn (avoiding the redundant double `--version` check).
 */
export async function resolveProviderBinaryWithVersion(
  provider: ProbeProvider,
  preferredBinaryPath?: string,
): Promise<ResolvedProviderBinary | null> {
  const binaryName = PROVIDER_BINARY_NAMES[provider]
  log.info('[local-ai] coding agent detection started', {
    provider,
    preferredBinaryPathPresent: preferredBinaryPath !== undefined && preferredBinaryPath !== '',
  })

  const candidates = uniqueValues([
    preferredBinaryPath,
    ...getFallbackBinaryCandidates(binaryName),
    ...(await getProviderKnownWindowsCandidates(provider)),
  ])

  for (const candidate of candidates) {
    const resolvedCandidates = await resolveBinaryCandidates(candidate)

    for (const resolved of resolvedCandidates) {
      const executablePath = provider === 'opencode' ? resolveOpenCodeWindowsBinary(resolved) : resolved

      try {
        const versionResult = await runProbeCommand(executablePath, ['--version'], PROBE_TIMEOUT_MS)
        const version = parseVersion(versionOutput(versionResult))
        log.info('[local-ai] coding agent detection resolved', {
          provider,
          candidate,
          resolvedCommand: executablePath,
          args: ['--version'],
        })
        return { resolvedPath: executablePath, version }
      } catch (error) {
        log.warn('[local-ai] coding agent detection candidate failed', {
          provider,
          candidate,
          resolvedCommand: executablePath,
          args: ['--version'],
          ...describeProbeError(error),
        })
      }
    }
  }

  log.warn('[local-ai] coding agent detection failed', { provider, candidates })
  return null
}

function authStatusFromRecordFlags(
  record: JsonObject | undefined,
): CLIProbeResult['auth'] | undefined {
  if (record === undefined) return undefined
  if (record.authenticated === true || record.loggedIn === true || record.auth === true) {
    return { status: 'authenticated' }
  }
  if (record.authenticated === false || record.loggedIn === false) {
    return { status: 'unauthenticated' }
  }
  return undefined
}

function parseClaudeAuthOutput(stdout: string, stderr: string): CLIProbeResult['auth'] {
  const combined = `${stdout}\n${stderr}`.toLowerCase()
  if (includesAny(combined, CLAUDE_UNAUTHENTICATED_MARKERS)) {
    return { status: 'unauthenticated' }
  }

  try {
    const parsed = parseJsonRecord(stdout.trim())
    const authStatus = authStatusFromRecordFlags(parsed)
    if (authStatus !== undefined) return authStatus
  } catch {
    // Not JSON, fall through.
  }

  if (combined.includes('authenticated') || combined.includes('logged in')) {
    return { status: 'authenticated' }
  }
  return { status: 'unknown' }
}

function probeStatusFromAuth(auth: CLIProbeResult['auth']): CLIProbeResult['status'] {
  return auth.status === 'authenticated' ? 'ready' : 'warning'
}

function authWarningMessage(auth: CLIProbeResult['auth'], providerName: string): string | undefined {
  if (auth.status === 'unknown') {
    return `Could not verify ${providerName} authentication status.`
  }
  return undefined
}

function notInstalledResult(binaryPath: string): CLIProbeResult {
  return {
    installed: false,
    version: null,
    auth: { status: 'unknown' },
    status: 'error',
    errorKind: 'not_installed',
    message: `${binaryPath} not found or not executable`,
  }
}

async function runClaudeAuthStatus(resolvedBinaryPath: string): Promise<CLIProbeResult['auth']> {
  const env = withAgentHomeEnv(createClaudeCodeSubscriptionEnv(process.env), process.env)
  // Prefer `claude auth status --json` (T3 Code ClaudeAuth.ts), falling back to plain `auth status`.
  for (const args of [
    ['auth', 'status', '--json'],
    ['auth', 'status'],
  ]) {
    try {
      const result = await runProbeCommand(resolvedBinaryPath, args, PROBE_TIMEOUT_MS, env)
      const parsed = parseClaudeAuthOutput(result.stdout, result.stderr)
      if (parsed.status !== 'unknown' || args.length === 2) return parsed
    } catch (error: unknown) {
      const probeError = toProbeError(error, 'not_executable')
      if (probeError.stdout !== '' || probeError.stderr !== '') {
        const lower = `${probeError.stdout}\n${probeError.stderr}`.toLowerCase()
        const unknownJsonFlag =
          args.includes('--json') && (lower.includes('unknown option') || lower.includes('unrecognized'))
        if (!unknownJsonFlag) {
          return parseClaudeAuthOutput(probeError.stdout, probeError.stderr)
        }
      } else if (args.length === 2) {
        return { status: 'unknown' }
      }
    }
  }
  return { status: 'unknown' }
}

export async function probeClaudeCode(binaryPath: string): Promise<CLIProbeResult> {
  return (await resolveAndProbeProvider('claude_code', binaryPath)).probe
}

type ProbeCompatibility = Pick<CLIProbeResult, 'compatibility'>

function compatibilityField(compatibility: CLIProbeResult['compatibility']): ProbeCompatibility {
  return compatibility === undefined ? {} : { compatibility }
}

function authProbeResult(
  resolved: ResolvedProviderBinary,
  auth: CLIProbeResult['auth'],
  copy: { providerName: string; unauthenticatedMessage: string; fallbackMessage?: string },
  compatibility?: CLIProbeResult['compatibility'],
): CLIProbeResult {
  if (auth.status === 'unauthenticated') {
    return {
      installed: true,
      version: resolved.version,
      auth,
      status: 'error',
      errorKind: 'unauthenticated',
      message: copy.unauthenticatedMessage,
      ...compatibilityField(compatibility),
    }
  }
  return {
    installed: true,
    version: resolved.version,
    auth,
    status: probeStatusFromAuth(auth),
    message: authWarningMessage(auth, copy.providerName) ?? copy.fallbackMessage,
    ...compatibilityField(compatibility),
  }
}

function handshakeFailureResult(
  resolved: ResolvedProviderBinary,
  auth: CLIProbeResult['auth'],
  label: string,
  error: unknown,
  compatibility?: CLIProbeResult['compatibility'],
): CLIProbeResult {
  const message = getErrorMessage(error)
  return {
    installed: true,
    version: resolved.version,
    auth,
    status: 'error',
    errorKind: appServerProbeErrorKindFromMessage(message.toLowerCase()),
    message: `${label} probe failed: ${message}`,
    ...compatibilityField(compatibility),
  }
}

async function probeResolvedClaudeCode(resolved: ResolvedProviderBinary): Promise<CLIProbeResult> {
  const auth = await runClaudeAuthStatus(resolved.resolvedPath)
  return authProbeResult(resolved, auth, {
    providerName: 'Claude Code',
    unauthenticatedMessage: 'Claude Code is not authenticated. Run `claude auth login` and try again.',
  })
}

function appServerProbeErrorKindFromMessage(lowerMessage: string): CLIProbeErrorKind {
  if (lowerMessage.includes('timed out')) return 'timed_out'
  if (lowerMessage.includes('exited before') || lowerMessage.includes('subprocess')) {
    return 'subprocess_exited'
  }
  return 'app_server_init_failed'
}

export async function probeCodex(
  binaryPath: string,
  args?: string[],
  clientInfo: ProbeClientInfo = DEFAULT_PROBE_CLIENT_INFO,
): Promise<CLIProbeResult> {
  return (await resolveAndProbeProvider('codex', binaryPath, args, clientInfo)).probe
}

async function probeResolvedCodex(
  resolved: ResolvedProviderBinary,
  args: string[] | undefined,
  clientInfo: ProbeClientInfo,
): Promise<CLIProbeResult> {
  const compat = checkCliCompatibility('codex', resolved.version)
  let auth: CLIProbeResult['auth']
  try {
    auth = await probeCodexAccount(resolved.resolvedPath, args, clientInfo)
  } catch (error: unknown) {
    return handshakeFailureResult(resolved, { status: 'unknown' }, 'Codex app-server', error, compat.status)
  }
  return authProbeResult(resolved, auth, {
    providerName: 'Codex',
    unauthenticatedMessage: 'Codex is not authenticated. Run `codex login` and try again.',
    fallbackMessage: compat.warning,
  }, compat.status)
}

function isOpenCodeModelCharacter(value: string | undefined): boolean {
  return (
    value !== undefined &&
    ((value >= 'a' && value <= 'z') ||
      (value >= 'A' && value <= 'Z') ||
      (value >= '0' && value <= '9') ||
      value === '_' ||
      value === '.' ||
      value === '-' ||
      value === '/' ||
      value === ':' ||
      value === '|' ||
      value === '+')
  )
}

function readOpenCodeModelId(value: string): string | undefined {
  const trimmed = value.trim()
  if (trimmed.length > 0 && [...trimmed].every((character) => isOpenCodeModelCharacter(character))) {
    return trimmed
  }

  let start = 0
  while (start < value.length) {
    while (start < value.length && !isOpenCodeModelCharacter(value[start])) start += 1
    let end = start
    let slashIndex = -1
    while (end < value.length && isOpenCodeModelCharacter(value[end])) {
      if (value[end] === '/') slashIndex = end
      end += 1
    }
    if (slashIndex > start && slashIndex < end - 1) return value.slice(start, end)
    start = end + 1
  }
  return undefined
}

export function parseOpenCodeModelIds(stdout: string, stderr: string): string[] {
  const models = new Set<string>()
  for (const line of `${stdout}\n${stderr}`.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed === '' || /^provider\b/i.test(trimmed)) continue
    const modelId = readOpenCodeModelId(trimmed)
    if (modelId !== undefined) models.add(modelId)
  }
  return [...models]
}

function getUnknownArray(value: unknown): unknown[] | undefined {
  if (!Array.isArray(value)) return undefined
  return value as unknown[]
}

function getOpenCodeAuthenticatedProviders(record: JsonObject): unknown[] | undefined {
  return getUnknownArray(record.providers) ?? getUnknownArray(record.authenticated)
}

function parseOpenCodeJsonAuth(stdout: string): CLIProbeResult['auth'] | undefined {
  try {
    const parsed: unknown = JSON.parse(stdout.trim())
    if (Array.isArray(parsed)) {
      return parsed.length > 0 ? { status: 'authenticated' } : { status: 'unauthenticated' }
    }
    const record = asRecord(parsed)
    if (record === undefined) return undefined
    const providers = getOpenCodeAuthenticatedProviders(record)
    if (providers !== undefined) {
      return providers.length > 0 ? { status: 'authenticated' } : { status: 'unauthenticated' }
    }
    return authStatusFromRecordFlags(record)
  } catch {
    return undefined
  }
}

function parseOpenCodeAuthOutput(stdout: string, stderr: string): CLIProbeResult['auth'] {
  const combined = `${stdout}\n${stderr}`.trim()
  const lower = combined.toLowerCase()
  if (includesAny(lower, OPEN_CODE_UNAUTHENTICATED_MARKERS)) {
    return { status: 'unauthenticated' }
  }
  if (combined === '') return { status: 'unknown' }

  const jsonAuth = parseOpenCodeJsonAuth(stdout)
  if (jsonAuth !== undefined) return jsonAuth

  const nonEmptyLines = combined
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !/^provider\b/i.test(line))
  if (nonEmptyLines.some((line) => OPEN_CODE_AUTHENTICATED_PATTERN.test(line))) {
    return { status: 'authenticated' }
  }
  return { status: 'unknown' }
}

function hasUsableOpenCodeFreeModels(stdout: string, stderr: string): boolean {
  return parseOpenCodeModelIds(stdout, stderr).some((model) =>
    /^(?:opencode\/)?.+(?:free|pickle)/i.test(model),
  )
}

// Mirrors T3 Code `provider-opencode`: cache v2+ permanently per binary path,
// while re-probing v1 so an in-place v1 -> v2 upgrade is detected automatically.
const openCodeV2MajorVersions = new Map<string, number>()

export function resetOpenCodeMajorVersionCacheForTesting(): void {
  openCodeV2MajorVersions.clear()
}

function parseMajorVersion(version: string | null): number | undefined {
  const major = Number.parseInt(version ?? '', 10)
  return Number.isNaN(major) ? undefined : major
}

export async function getOpenCodeMajorVersion(binaryPath: string): Promise<number> {
  const cachedV2 = openCodeV2MajorVersions.get(binaryPath)
  if (cachedV2 !== undefined) return cachedV2

  const result = await runProbeCommand(binaryPath, ['--version'], OPENCODE_VERSION_TIMEOUT_MS)
  const major = parseMajorVersion(parseVersion(versionOutput(result)))
  if (major === undefined) {
    throw new Error(`Could not read the OpenCode version from \`${binaryPath} --version\`.`)
  }
  if (major >= 2) {
    openCodeV2MajorVersions.set(binaryPath, major)
  }
  return major
}

function openCodeProbeArgs(
  args: string[] | undefined,
  command: string[],
  isOpenCode2: boolean,
): string[] {
  const probeArgs = [...(args ?? []), ...command]
  if (isOpenCode2) probeArgs.push('--standalone')
  return probeArgs
}

async function getOpenCodeAuth(
  resolvedBinaryPath: string,
  args: string[] | undefined,
  isOpenCode2: boolean,
): Promise<CLIProbeResult['auth']> {
  try {
    const authResult = await runProbeCommand(
      resolvedBinaryPath,
      openCodeProbeArgs(args, ['auth', 'list'], isOpenCode2),
      PROBE_TIMEOUT_MS,
    )
    return parseOpenCodeAuthOutput(authResult.stdout, authResult.stderr)
  } catch (error: unknown) {
    const probeError = toProbeError(error, 'not_executable')
    return parseOpenCodeAuthOutput(probeError.stdout, probeError.stderr)
  }
}

async function hasOpenCodeFreeModels(
  resolvedBinaryPath: string,
  args: string[] | undefined,
  isOpenCode2: boolean,
): Promise<boolean> {
  try {
    const modelsResult = await runProbeCommand(
      resolvedBinaryPath,
      openCodeProbeArgs(args, ['models'], isOpenCode2),
      PROBE_TIMEOUT_MS,
    )
    return hasUsableOpenCodeFreeModels(modelsResult.stdout, modelsResult.stderr)
  } catch {
    return false
  }
}

export async function probeOpenCode(binaryPath: string, args?: string[]): Promise<CLIProbeResult> {
  return (await resolveAndProbeProvider('opencode', binaryPath, args)).probe
}

async function probeResolvedOpenCode(
  resolved: ResolvedProviderBinary,
  args: string[] | undefined,
): Promise<CLIProbeResult> {
  const major = parseMajorVersion(resolved.version)
  const isOpenCode2 = major !== undefined && major >= 2
  if (isOpenCode2) {
    openCodeV2MajorVersions.set(resolved.resolvedPath, major)
  } else {
    openCodeV2MajorVersions.delete(resolved.resolvedPath)
  }

  let auth = await getOpenCodeAuth(resolved.resolvedPath, args, isOpenCode2)
  let hasFreeModels = false
  if (auth.status !== 'authenticated') {
    hasFreeModels = await hasOpenCodeFreeModels(resolved.resolvedPath, args, isOpenCode2)
    if (hasFreeModels) auth = { status: 'authenticated' }
  }

  return authProbeResult(resolved, auth, {
    providerName: 'OpenCode',
    unauthenticatedMessage: 'OpenCode is not authenticated. Run `opencode auth login` and try again.',
    fallbackMessage: hasFreeModels ? 'OpenCode free hosted models are available.' : undefined,
  })
}

/**
 * Reads `agy login --status`. Only the exit status and the "not signed in" wording are used: the success
 * output names the signed-in account, which a probe must not keep.
 */
export function parseAntigravityAuthStatus(
  outcome: { exitCode: number | null; stdout: string; stderr: string },
): CLIProbeResult['auth'] {
  if (outcome.exitCode === 0) return { status: 'authenticated' }
  const lower = `${outcome.stdout}\n${outcome.stderr}`.toLowerCase()
  if (includesAny(lower, ANTIGRAVITY_UNAUTHENTICATED_MARKERS)) return { status: 'unauthenticated' }
  return { status: 'unknown' }
}

async function readAntigravityAuth(binaryPath: string): Promise<CLIProbeResult['auth']> {
  try {
    const result = await runProbeCommand(binaryPath, ['login', '--status'], PROBE_TIMEOUT_MS)
    return parseAntigravityAuthStatus({ exitCode: 0, stdout: result.stdout, stderr: result.stderr })
  } catch (error: unknown) {
    const probeError = toProbeError(error, 'not_executable')
    return parseAntigravityAuthStatus({
      exitCode: probeError.exitCode ?? 1,
      stdout: probeError.stdout,
      stderr: probeError.stderr,
    })
  }
}

export async function probeAntigravity(
  binaryPath: string,
  clientInfo: ProbeClientInfo = DEFAULT_PROBE_CLIENT_INFO,
): Promise<CLIProbeResult> {
  return (await resolveAndProbeProvider('antigravity', binaryPath, undefined, clientInfo)).probe
}

async function probeResolvedAntigravity(
  resolved: ResolvedProviderBinary,
  clientInfo: ProbeClientInfo,
): Promise<CLIProbeResult> {
  const auth = await readAntigravityAuth(resolved.resolvedPath)
  if (auth.status !== 'unauthenticated') {
    try {
      await probeAntigravityAcp(resolved.resolvedPath, clientInfo)
    } catch (error: unknown) {
      return handshakeFailureResult(resolved, auth, 'Antigravity ACP', error)
    }
  }
  return authProbeResult(resolved, auth, {
    providerName: 'Antigravity',
    unauthenticatedMessage: 'Antigravity is not signed in. Run `agy login` and try again.',
  })
}

function getRpcErrorMessage(value: unknown): string {
  const record = asRecord(value)
  if (typeof record?.message === 'string') return record.message
  return JSON.stringify(value)
}

function parseProbeLine(line: string): JsonObject | undefined {
  try {
    return parseJsonRecord(line)
  } catch {
    return undefined
  }
}

function childExitMessage(command: string, code: number | null, signal: NodeJS.Signals | null): string {
  return `${command} exited before probe completed (code=${String(code)}, signal=${String(signal)})`
}

function createProbeCleanup(
  timeout: NodeJS.Timeout,
  output: readline.Interface,
  child: ChildProcess,
): () => Promise<void> {
  let cleanup: Promise<void> | undefined
  return () => {
    if (cleanup !== undefined) return cleanup
    cleanup = (async () => {
      clearTimeout(timeout)
      output.removeAllListeners()
      output.close()
      child.removeAllListeners()
      await terminateProcessTree(child)
    })()
    return cleanup
  }
}

interface JsonRpcProbeControl<T> {
  write(message: unknown): void
  finish(value: T): void
  fail(error: Error): void
}

interface JsonRpcProbeOptions<T> {
  invocation: CommandInvocation
  shell?: boolean
  timeoutMs: number
  timeoutMessage: string
  exitLabel: string
  start(control: JsonRpcProbeControl<T>, stdinWritable: boolean): void
  onMessage(message: JsonObject, control: JsonRpcProbeControl<T>): void
}

function runJsonRpcProbe<T>(options: JsonRpcProbeOptions<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const child = getAgentProcessRuntime().spawn(options.invocation.command, options.invocation.args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      ...(options.shell === undefined ? {} : { shell: options.shell }),
      env: createProbeEnv(process.env),
    })
    const output = readline.createInterface({ input: child.stdout })
    let completed = false

    const timeout = setTimeout(() => {
      if (!completed) control.fail(new Error(options.timeoutMessage))
    }, options.timeoutMs)

    const cleanup = createProbeCleanup(timeout, output, child)
    const settle = async (complete: () => void): Promise<void> => {
      completed = true
      await cleanup()
      complete()
    }
    const control: JsonRpcProbeControl<T> = {
      write: (message) => {
        if (child.stdin.writable) child.stdin.write(`${JSON.stringify(message)}\n`)
      },
      finish: (value) => {
        void settle(() => {
          resolve(value)
        })
      },
      fail: (error) => {
        void settle(() => {
          reject(error)
        })
      },
    }

    output.on('line', (line) => {
      const parsed = parseProbeLine(line)
      if (parsed !== undefined) options.onMessage(parsed, control)
    })
    child.once('error', (err) => {
      if (!completed) control.fail(err)
    })
    child.once('exit', (code, signal) => {
      if (!completed) control.fail(new Error(childExitMessage(options.exitLabel, code, signal)))
    })
    options.start(control, child.stdin.writable)
  })
}

function runAntigravityAcpInitialize(
  binaryPath: string,
  geminiDir: string,
  clientInfo: ProbeClientInfo,
): Promise<void> {
  return runJsonRpcProbe<undefined>({
    invocation: { command: binaryPath, args: ['acp', '--gemini-dir', geminiDir] },
    shell: process.platform === 'win32',
    timeoutMs: ANTIGRAVITY_ACP_PROBE_TIMEOUT_MS,
    timeoutMessage: 'Antigravity ACP probe timed out',
    exitLabel: 'agy acp',
    start: (control, stdinWritable) => {
      if (!stdinWritable) {
        control.fail(new Error('Antigravity ACP stdin closed before initialize'))
        return
      }
      control.write({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: 1,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
          clientInfo,
        },
      })
    },
    onMessage: (parsed, control) => {
      if (parsed.id !== 1) return
      if (parsed.error !== undefined) {
        control.fail(new Error(`Antigravity initialize failed: ${getRpcErrorMessage(parsed.error)}`))
        return
      }
      if (asRecord(parsed.result) === undefined) {
        control.fail(new Error('Antigravity initialize returned an invalid response'))
        return
      }
      // Passive probe: never send `authenticate` (can trigger browser login popups).
      control.finish(undefined)
    },
  })
}

/** Runs the ACP handshake against a throwaway config folder, so a probe never writes to the user's `~/.gemini`. */
async function probeAntigravityAcp(binaryPath: string, clientInfo: ProbeClientInfo): Promise<void> {
  const isolated = await createIsolatedAntigravityHome()
  try {
    await runAntigravityAcpInitialize(binaryPath, isolated.geminiDir, clientInfo)
  } finally {
    await isolated.dispose()
  }
}

function authStatusFromCodexError(error: unknown): CLIProbeResult['auth'] {
  const message = getRpcErrorMessage(error).toLowerCase()
  if (message.includes('not logged in') || message.includes('unauthenticated')) {
    return { status: 'unauthenticated' }
  }
  return { status: 'unknown' }
}

function authStatusFromCodexAccount(
  result: JsonObject | undefined,
): CLIProbeResult['auth'] {
  if (result === undefined) return { status: 'unknown' }
  const account = asRecord(result.account)
  const email = result.email
  const authenticated =
    (typeof email === 'string' && email.length > 0) ||
    result.type === 'chatgpt' ||
    result.type === 'apiKey' ||
    account?.type === 'chatgpt' ||
    account?.type === 'apiKey'
  if (authenticated) return { status: 'authenticated' }
  if (result.requiresOpenaiAuth === false) return { status: 'authenticated' }
  if (result.requiresOpenaiAuth === true && account === undefined) {
    return { status: 'unauthenticated' }
  }
  return { status: 'unknown' }
}

function probeCodexAccount(
  binaryPath: string,
  extraArgs: string[] | undefined,
  clientInfo: ProbeClientInfo,
): Promise<CLIProbeResult['auth']> {
  const spawnArgs = [...(extraArgs ?? []), 'app-server']
  let invocation: CommandInvocation = { command: binaryPath, args: spawnArgs }
  if (process.platform === 'win32' && isWindowsCmdShim(binaryPath)) {
    invocation = createWindowsCmdInvocation(binaryPath, spawnArgs, createProbeEnv(process.env))
  }
  const initId = 1
  const accountId = 2
  return runJsonRpcProbe<CLIProbeResult['auth']>({
    invocation,
    timeoutMs: CODEX_PROBE_TIMEOUT_MS,
    timeoutMessage: 'Codex app-server probe timed out',
    exitLabel: 'codex app-server',
    start: (control) => {
      control.write({
        id: initId,
        method: 'initialize',
        params: {
          clientInfo,
          capabilities: {
            experimentalApi: true,
            optOutNotificationMethods: ['turn/diff/updated'],
          },
        },
      })
    },
    onMessage: (parsed, control) => {
      if (parsed.id === initId) {
        if (parsed.error !== undefined) {
          control.fail(new Error(`Codex initialize failed: ${getRpcErrorMessage(parsed.error)}`))
          return
        }
        control.write({ method: 'initialized' })
        // Passive account check: `refreshToken: false` avoids mutating auth tokens during probes.
        control.write({ id: accountId, method: 'account/read', params: { refreshToken: false } })
        return
      }
      if (parsed.id === accountId) {
        if (parsed.error !== undefined) {
          control.finish(authStatusFromCodexError(parsed.error))
          return
        }
        control.finish(authStatusFromCodexAccount(asRecord(parsed.result)))
      }
    },
  })
}

export async function detectBinary(
  provider: ProbeProvider,
  preferredBinaryPath?: string,
): Promise<string | null> {
  const resolved = await resolveProviderBinaryWithVersion(provider, preferredBinaryPath)
  return resolved?.resolvedPath ?? null
}

export interface DoctorResult {
  provider: ProbeProvider
  binaryPath: string
  probe: CLIProbeResult
  resolvedPath?: string
  stderrTail?: string
}

type ResolvedProviderProbe = (
  resolved: ResolvedProviderBinary,
  args: string[] | undefined,
  clientInfo: ProbeClientInfo,
) => Promise<CLIProbeResult>

const RESOLVED_PROVIDER_PROBES: Record<ProbeProvider, ResolvedProviderProbe> = {
  claude_code: (resolved) => probeResolvedClaudeCode(resolved),
  codex: probeResolvedCodex,
  opencode: (resolved, args) => probeResolvedOpenCode(resolved, args),
  antigravity: (resolved, _args, clientInfo) => probeResolvedAntigravity(resolved, clientInfo),
}

export interface ResolvedProbeResult {
  resolvedPath: string | null
  probe: CLIProbeResult
}

/**
 * Detects a provider binary and probes it with one `--version` spawn: the same
 * result as `detectBinary` followed by the provider's probe function.
 */
export async function resolveAndProbeProvider(
  provider: ProbeProvider,
  binaryPath: string,
  args?: string[],
  clientInfo: ProbeClientInfo = DEFAULT_PROBE_CLIENT_INFO,
): Promise<ResolvedProbeResult> {
  const resolved = await resolveProviderBinaryWithVersion(provider, binaryPath)
  if (resolved === null) return { resolvedPath: null, probe: notInstalledResult(binaryPath) }
  const probe = await RESOLVED_PROVIDER_PROBES[provider](resolved, args, clientInfo)
  return { resolvedPath: resolved.resolvedPath, probe }
}

export async function doctor(
  provider: ProbeProvider,
  binaryPath: string,
  args?: string[],
): Promise<DoctorResult> {
  const { resolvedPath, probe } = await resolveAndProbeProvider(provider, binaryPath, args)

  let stderrTail: string | undefined
  if (!probe.installed || probe.status === 'error') {
    try {
      const result = await runProbeCommand(resolvedPath ?? binaryPath, ['--version'], PROBE_TIMEOUT_MS)
      const sanitized = sanitizeStderrTail(result.stderr).slice(-500)
      if (sanitized !== '') stderrTail = sanitized
    } catch {
      // Already captured in probe.
    }
  }

  return {
    provider,
    binaryPath,
    probe,
    resolvedPath: resolvedPath ?? undefined,
    stderrTail,
  }
}
