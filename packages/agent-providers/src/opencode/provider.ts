import type { ChildProcess } from 'child_process'
import { randomBytes } from 'crypto'
import { mkdtemp, rm, writeFile } from 'fs/promises'
import os from 'os'
import path from 'path'
import readline from 'readline'
import type { Readable } from 'stream'
import { z } from 'zod'
import { agentProvidersLogger as log } from '../logger.js'
import { getAgentProcessRuntime } from '../process/process-runtime.js'
import { createCommandInvocation, resolveOpenCodeWindowsBinary } from '../probe/binary-resolution.js'
import { getOpenCodeMajorVersion } from '../probe/cli-probe.js'
import { terminateProcessTree } from '../process/local-process.js'
import { createAssistantTextJoiner } from '../create-assistant-text-joiner.js'
import { createCodingAgentsProcessEnv } from '../process/process-env.js'
import { createProcessPool } from '../process/process-pool.js'
import { sanitizeStderrTail } from '../process/stderr.js'
import {
  asFiniteNumber,
  asNonEmptyString,
  asRecord,
  resolveAccessLevel,
  type AccessLevel,
  type JsonObject,
  type ProviderDebugRecorder,
  type ProviderExecutionResult,
  type ProviderMcpEndpoint,
  type ProviderMcpIdentity,
  type ProviderStreamDelta,
  type ProviderTokenUsage,
} from '../types.js'
import { OpenCode2HttpClient } from './http-client.js'

export const openCode2TransportModeSchema = z.enum(['auto', 'http', 'cli'])
export type OpenCode2TransportMode = z.infer<typeof openCode2TransportModeSchema>

/** Env vars that apply OpenCode's restricted permission set; empty for full access. */
export interface OpenCodePermissionEnv {
  OPENCODE_PERMISSION?: string
}

interface OpenCodeEnvOverrides {
  [name: string]: string | undefined
}

interface OpenCodeLocalMcpServer {
  type: 'local'
  command: string[]
}

interface OpenCodeMcpConfig {
  [serverName: string]: OpenCodeLocalMcpServer
}

export interface OpenCodeExecutionOptions {
  prompt: string
  binaryPath: string
  abortController: AbortController
  cwd?: string
  model?: string
  accessLevel?: AccessLevel
  traitValues?: Record<string, string | boolean>
  opencodeArgs?: string[]
  mcpEndpoint?: ProviderMcpEndpoint
  /** Name under which `mcpEndpoint` is registered in OpenCode config (default: 'bitsentry'). */
  hostMcpServerName?: string
  /** Names of allowed host MCP tools (without server prefix) to grant `allow` permission. */
  hostToolNames?: readonly string[]
  /** Optional prompt transformer for adding host scope/guardrails. */
  formatPrompt?: (prompt: string, accessLevel: AccessLevel) => string
  /** Transport for OpenCode 2.x: `'auto'` probes HTTP+SSE and falls back to CLI (default: `'auto'`). */
  transport?: OpenCode2TransportMode
  /** Optional session ID to continue on OpenCode 2.x HTTP transport. */
  resumeSessionId?: string
  onDelta?: (delta: ProviderStreamDelta) => void
  debug?: ProviderDebugRecorder
}

const MAX_OUTPUT_LENGTH = 50_000
const MAX_STDERR_LENGTH = 5_000
const OPENCODE_SERVER_START_TIMEOUT_MS = 30_000
const OPENCODE_SQLITE_LOCK_RETRIES = 3
const OPENCODE_SQLITE_LOCK_RETRY_MS = 250

type OpenCodeAssistantDelta = { type: 'text' | 'reasoning'; text: string; partId?: string }

interface OpenCodeExecutionState {
  output: string
  sawStdout: boolean
  nonJsonStdout: string
  parsedJsonLineCount: number
  stderr: string
  jsonErrorMessage?: string
  sessionId?: string
  tokenUsage?: ProviderTokenUsage
  previousTextByPartId: Map<string, string>
  wasAborted: boolean
  termination?: Promise<void>
}

type AppendOpenCodeOutput = (text: string, partId?: string) => void
type OpenCodeChildProcess = ChildProcess & {
  stdout: Readable
  stderr: Readable
}

const INPUT_TOKEN_FIELDS = ['inputTokens', 'input_tokens', 'promptTokens', 'prompt_tokens', 'input'] as const
const OUTPUT_TOKEN_FIELDS = ['outputTokens', 'output_tokens', 'completionTokens', 'completion_tokens', 'output'] as const
const CONTEXT_TOKEN_FIELDS = ['contextTokens', 'context_tokens', 'totalTokens', 'total_tokens', 'total'] as const
const CONTEXT_LIMIT_FIELDS = ['contextLimit', 'context_limit', 'modelContextWindow', 'model_context_window'] as const
const ERROR_MESSAGE_FIELDS = ['message', 'description', 'reason'] as const

const OPENCODE_RESTRICTED_PERMISSION = {
  read: 'allow',
  glob: 'allow',
  grep: 'allow',
  edit: 'allow',
  bash: 'deny',
  webfetch: 'deny',
  websearch: 'deny',
  codesearch: 'deny',
  external_directory: 'deny',
  task: 'deny',
  question: 'allow',
} as const

// OpenCode 2 adds Code Mode (`execute`) and browser automation.
const OPENCODE_2_RESTRICTED_PERMISSION = {
  ...OPENCODE_RESTRICTED_PERMISSION,
  execute: 'deny',
  browser: 'deny',
} as const

const OPENCODE_RUNBOOK_ONLY_PERMISSION = {
  '*': 'deny',
  ...Object.fromEntries(Object.keys(OPENCODE_2_RESTRICTED_PERMISSION).map((name) => [name, 'deny'])),
  list: 'deny',
  lsp: 'deny',
  write: 'deny',
  patch: 'deny',
  todowrite: 'deny',
  skill: 'deny',
  question: 'allow',
}

export function createOpenCodePermissionEnv(
  accessLevel: AccessLevel,
  hostToolPermissions: Record<string, 'allow'> = {},
): OpenCodePermissionEnv {
  if (accessLevel === 'full-access') return {}
  const builtIn = accessLevel === 'runbook-only' ? OPENCODE_RUNBOOK_ONLY_PERMISSION : OPENCODE_RESTRICTED_PERMISSION
  return { OPENCODE_PERMISSION: JSON.stringify({ ...builtIn, ...hostToolPermissions }) }
}

export function buildOpenCodeHostToolPermissions(
  hostMcpServerName: string,
  hostToolNames: readonly string[],
): Record<string, 'allow'> {
  return Object.fromEntries(
    hostToolNames.map((toolName) => [`${hostMcpServerName}_${toolName}`, 'allow'] as const),
  )
}

function stringField(record: JsonObject | undefined, field: string): string | undefined {
  if (record === undefined || typeof record[field] !== 'string') return undefined
  return record[field]
}

function firstNumberField(record: JsonObject, fields: readonly string[]): number | undefined {
  for (const field of fields) {
    const value = asFiniteNumber(record[field])
    if (value !== undefined) return value
  }
  return undefined
}

function firstStringField(
  record: JsonObject | undefined,
  fields: readonly string[],
): string | undefined {
  if (record === undefined) return undefined
  for (const field of fields) {
    const value = asNonEmptyString(record[field])
    if (value !== undefined) return value
  }
  return undefined
}

function getOpenCodeVariant(traitValues?: Record<string, string | boolean>): string | undefined {
  const effort = traitValues?.effort
  if (typeof effort !== 'string') return undefined
  const trimmed = effort.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function buildEffectivePrompt(options: OpenCodeExecutionOptions, accessLevel: AccessLevel): string {
  if (options.formatPrompt !== undefined) {
    return options.formatPrompt(options.prompt, accessLevel)
  }
  if (accessLevel === 'full-access') return options.prompt
  return [
    'You are executing inside auto-accept-edits mode.',
    'Do not run shell commands, browse the web, or access external directories.',
    'Use only safe local read/edit style capabilities if the provider permits them.',
    '',
    options.prompt,
  ].join('\n')
}

function extractSessionId(value: unknown): string | undefined {
  const record = asRecord(value)
  if (record === undefined) return undefined
  for (const key of ['sessionID', 'sessionId', 'session_id']) {
    if (typeof record[key] === 'string') return record[key]
  }
  for (const raw of Object.values(record)) {
    const nested = extractSessionId(raw)
    if (nested !== undefined) return nested
  }
  return undefined
}

function extractTokenUsage(value: unknown): ProviderTokenUsage | undefined {
  const record = asRecord(value)
  if (record === undefined) return undefined
  const usage = asRecord(record.usage) ?? asRecord(record.tokenUsage) ?? record
  const inputTokens = firstNumberField(usage, INPUT_TOKEN_FIELDS)
  const outputTokens = firstNumberField(usage, OUTPUT_TOKEN_FIELDS)
  const contextTokens = firstNumberField(usage, CONTEXT_TOKEN_FIELDS)
  const contextLimit = firstNumberField(usage, CONTEXT_LIMIT_FIELDS)
  if (
    inputTokens !== undefined ||
    outputTokens !== undefined ||
    contextTokens !== undefined ||
    contextLimit !== undefined
  ) {
    return {
      inputTokens: inputTokens ?? 0,
      outputTokens: outputTokens ?? 0,
      contextTokens,
      contextLimit,
    }
  }
  for (const raw of Object.values(record)) {
    const nested = extractTokenUsage(raw)
    if (nested !== undefined) return nested
  }
  return undefined
}

function getPartStreamKind(part: JsonObject | undefined): OpenCodeAssistantDelta['type'] | undefined {
  if (part?.type === 'text') return 'text'
  if (part?.type === 'reasoning') return 'reasoning'
  return undefined
}

function getPartTextDelta(
  part: JsonObject | undefined,
  previousTextByPartId: Map<string, string>,
): OpenCodeAssistantDelta | undefined {
  if (part === undefined || typeof part.text !== 'string') return undefined
  const streamKind = getPartStreamKind(part)
  if (streamKind === undefined) return undefined

  const partId = stringField(part, 'id')
  if (partId === undefined || partId.length === 0) {
    return { type: streamKind, text: part.text }
  }

  const previousText = previousTextByPartId.get(partId) ?? ''
  previousTextByPartId.set(partId, part.text)
  const text = part.text.startsWith(previousText) ? part.text.slice(previousText.length) : part.text
  return { type: streamKind, text, partId }
}

function extractUpdatedPartDelta(
  properties: JsonObject | undefined,
  previousTextByPartId: Map<string, string>,
): OpenCodeAssistantDelta | undefined {
  const updatedPart = asRecord(properties?.part)
  if (typeof properties?.delta !== 'string') {
    return getPartTextDelta(updatedPart, previousTextByPartId)
  }
  const streamKind = getPartStreamKind(updatedPart)
  if (streamKind === undefined) return undefined
  const partId = stringField(updatedPart, 'id')
  if (partId !== undefined && partId.length > 0) {
    let nextText = `${previousTextByPartId.get(partId) ?? ''}${properties.delta}`
    if (typeof updatedPart?.text === 'string') nextText = updatedPart.text
    previousTextByPartId.set(partId, nextText)
  }
  return { type: streamKind, text: properties.delta, partId }
}

function extractOpenCodeAssistantDelta(
  value: unknown,
  previousTextByPartId: Map<string, string>,
): OpenCodeAssistantDelta | undefined {
  const record = asRecord(value)
  if (record === undefined) return undefined

  const type = stringField(record, 'type') ?? ''
  const part = asRecord(record.part)
  if (type === 'text') return getPartTextDelta(part, previousTextByPartId)

  const properties = asRecord(record.properties)
  if (type === 'message.part.delta') {
    if (typeof properties?.delta !== 'string') return undefined
    const deltaPart = asRecord(properties.part) ?? part
    const streamKind = getPartStreamKind(deltaPart)
    const partId = stringField(deltaPart, 'id') ?? stringField(properties, 'partID')
    return streamKind === undefined ? undefined : { type: streamKind, text: properties.delta, partId }
  }

  if (type === 'message.part.updated') {
    return extractUpdatedPartDelta(properties, previousTextByPartId)
  }

  return undefined
}

function extractOpenCodeErrorDetail(value: unknown): string | undefined {
  const direct = asNonEmptyString(value)
  if (direct !== undefined) return direct
  const record = asRecord(value)
  if (record === undefined) return undefined

  const message = firstStringField(record, ERROR_MESSAGE_FIELDS)
  if (message !== undefined) return message

  const data = asRecord(record.data)
  const dataMessage = firstStringField(data, ERROR_MESSAGE_FIELDS)
  const dataRef = asNonEmptyString(data?.ref)
  if (dataMessage !== undefined) {
    return dataRef === undefined ? dataMessage : `${dataMessage} (ref: ${dataRef})`
  }
  if (dataRef !== undefined) return `OpenCode error ref: ${dataRef}`

  return (
    extractOpenCodeErrorDetail(record.error) ??
    extractOpenCodeErrorDetail(record.cause) ??
    asNonEmptyString(record.name)
  )
}

function extractOpenCodeErrorMessage(value: unknown): string | undefined {
  const record = asRecord(value)
  if (record === undefined) return undefined
  const type = stringField(record, 'type') ?? ''
  if (type !== 'error' && type !== 'session.error') return undefined

  const properties = asRecord(record.properties)
  for (const candidate of [record.error, record.message, record.data, properties?.error, properties]) {
    const detail = extractOpenCodeErrorDetail(candidate)
    if (detail !== undefined) return detail
  }
  return undefined
}

function createOpenCodeProcess(
  binaryPath: string,
  args: string[],
  cwd: string,
  env: Record<string, string | undefined>,
): OpenCodeChildProcess {
  const invocation = createCommandInvocation(binaryPath, args)
  return getAgentProcessRuntime().spawn(invocation.command, invocation.args, {
    cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
    env: {
      ...createCodingAgentsProcessEnv(process.env),
      ...env,
    },
  }) as OpenCodeChildProcess
}

function createHostMcpConfig(
  endpoint: ProviderMcpEndpoint,
  serverName: string,
): OpenCodeMcpConfig {
  return {
    [serverName]: {
      type: 'local',
      command: [endpoint.command, ...endpoint.args],
    },
  }
}

function getLoggedHostToolPermissions(
  endpoint: ProviderMcpEndpoint,
  accessLevel: AccessLevel,
  serverName: string,
  hostToolNames: readonly string[],
): Record<string, 'allow'> {
  const hostToolPermissions = buildOpenCodeHostToolPermissions(serverName, hostToolNames)
  log.info('[opencode-provider] configured host tool permissions', {
    agentSessionId: endpoint.agentSessionId,
    accessLevel,
    toolNames: [...hostToolNames],
  })
  return hostToolPermissions
}

async function createOpenCodeMcpConfig(
  endpoint: ProviderMcpEndpoint | undefined,
  accessLevel: AccessLevel,
  serverName: string,
  hostToolNames: readonly string[],
): Promise<{ directory: string; path: string } | undefined> {
  if (endpoint === undefined) return undefined
  const directory = await mkdtemp(path.join(os.tmpdir(), 'bitsentry-opencode-mcp-'))
  const configPath = path.join(directory, 'opencode.json')
  await writeFile(
    configPath,
    JSON.stringify({
      mcp: createHostMcpConfig(endpoint, serverName),
      permission: {
        ...OPENCODE_RUNBOOK_ONLY_PERMISSION,
        ...getLoggedHostToolPermissions(endpoint, accessLevel, serverName, hostToolNames),
      },
    }),
    'utf8',
  )
  return { directory, path: configPath }
}

function createOpenCode2Env(
  endpoint: ProviderMcpEndpoint | undefined,
  accessLevel: AccessLevel,
  serverName: string,
  hostToolNames: readonly string[],
): OpenCodeEnvOverrides {
  if (endpoint === undefined) {
    if (accessLevel === 'full-access') return {}
    return { OPENCODE_CONFIG_CONTENT: JSON.stringify({ permission: OPENCODE_2_RESTRICTED_PERMISSION }) }
  }
  return {
    ...endpoint.env,
    OPENCODE_CONFIG_CONTENT: JSON.stringify({
      mcp: createHostMcpConfig(endpoint, serverName),
      permission: {
        ...OPENCODE_RUNBOOK_ONLY_PERMISSION,
        ...getLoggedHostToolPermissions(endpoint, accessLevel, serverName, hostToolNames),
      },
    }),
  }
}

function defaultOpenCodeDataHome(): string {
  if (process.platform === 'win32') {
    return process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming')
  }
  return path.join(os.homedir(), '.local', 'share')
}

function getOpenCodeFailureDetail(state: OpenCodeExecutionState): string {
  const dataHome = process.env.XDG_DATA_HOME ?? defaultOpenCodeDataHome()
  const logHint = `OpenCode logs: ${path.join(dataHome, 'opencode', 'log')}`

  if (state.jsonErrorMessage !== undefined) return `${state.jsonErrorMessage}\n${logHint}`
  const stderrDetail = sanitizeStderrTail(state.stderr)
  if (stderrDetail.length > 0) return `${stderrDetail}\n${logHint}`
  return `unknown error\n${logHint}`
}

function finalizeOpenCodeResult(
  state: OpenCodeExecutionState,
  exitCode: number | null,
  options: OpenCodeExecutionOptions,
  accessLevel: AccessLevel,
): ProviderExecutionResult {
  if (state.wasAborted) {
    return {
      output: state.output,
      sessionId: state.sessionId,
      exitCode: exitCode ?? -1,
      tokenUsage: state.tokenUsage,
    }
  }

  const reportedErrorOnly = state.jsonErrorMessage !== undefined && state.output.trim().length === 0
  if (exitCode !== 0 || reportedErrorOnly) {
    options.onDelta?.({ type: 'status', status: 'failed' })
    let failure = `OpenCode exited with code ${String(exitCode)}`
    if (exitCode === 0) failure = 'OpenCode reported an error'
    throw new Error(`${failure}: ${getOpenCodeFailureDetail(state)}`)
  }

  if (state.output.trim().length === 0 && state.parsedJsonLineCount === 0 && state.sawStdout) {
    state.output = state.nonJsonStdout.trim().slice(0, MAX_OUTPUT_LENGTH)
    options.debug?.recordAnomaly('opencode.completed_without_stream_deltas', {
      provider: 'opencode',
      accessLevel,
      sessionId: state.sessionId ?? null,
      finalTextLength: state.output.length,
    })
  } else if (state.output.trim().length === 0 && state.parsedJsonLineCount > 0) {
    options.debug?.recordAnomaly('opencode.completed_without_text_events', {
      provider: 'opencode',
      accessLevel,
      sessionId: state.sessionId ?? null,
      jsonLineCount: state.parsedJsonLineCount,
    })
  }

  options.onDelta?.({ type: 'status', status: 'completed' })
  return {
    output: state.output,
    sessionId: state.sessionId,
    exitCode: exitCode ?? undefined,
    tokenUsage: state.tokenUsage,
  }
}

async function runOpenCodeProcess(
  binaryPath: string,
  args: string[],
  cwd: string,
  env: Record<string, string | undefined>,
  options: OpenCodeExecutionOptions,
  accessLevel: AccessLevel,
): Promise<{ state: OpenCodeExecutionState; exitCode: number | null }> {
  const child = createOpenCodeProcess(binaryPath, args, cwd, env)
  const state: OpenCodeExecutionState = {
    output: '',
    sawStdout: false,
    nonJsonStdout: '',
    parsedJsonLineCount: 0,
    stderr: '',
    previousTextByPartId: new Map<string, string>(),
    wasAborted: false,
  }

  const textJoiner = createAssistantTextJoiner()
  const appendOutput: AppendOpenCodeOutput = (rawText, partId) => {
    if (rawText.length === 0 || state.output.length >= MAX_OUTPUT_LENGTH) return
    const text = textJoiner.join(rawText, partId)
    state.output = (state.output + text).slice(0, MAX_OUTPUT_LENGTH)
    options.onDelta?.({ type: 'text', text })
  }

  const stdoutLines = readline.createInterface({ input: child.stdout })
  stdoutLines.on('line', (line) => {
    if (state.wasAborted) return
    const trimmed = line.trim()
    if (trimmed.length === 0) return
    state.sawStdout = true
    try {
      const parsed = JSON.parse(trimmed) as unknown
      state.parsedJsonLineCount += 1
      state.sessionId = state.sessionId ?? extractSessionId(parsed)
      const nextUsage = extractTokenUsage(parsed)
      if (nextUsage !== undefined) {
        state.tokenUsage = nextUsage
        options.onDelta?.({ type: 'token_usage', tokenUsage: nextUsage })
      }
      const errMsg = extractOpenCodeErrorMessage(parsed)
      if (errMsg !== undefined) {
        state.jsonErrorMessage =
          state.jsonErrorMessage === undefined ? errMsg : `${state.jsonErrorMessage}\n${errMsg}`
      }
      const delta = extractOpenCodeAssistantDelta(parsed, state.previousTextByPartId)
      if (delta !== undefined && delta.text.length > 0) {
        if (delta.type === 'text') appendOutput(delta.text, delta.partId)
        else options.onDelta?.({ type: 'reasoning', text: delta.text })
        options.debug?.recordEvent('opencode.delta_received', {
          provider: 'opencode',
          accessLevel,
          sessionId: state.sessionId ?? null,
          deltaKind: delta.type,
          deltaLength: delta.text.length,
          accumulatedLength: state.output.length,
        })
      }
    } catch {
      if (state.nonJsonStdout.length < MAX_OUTPUT_LENGTH) state.nonJsonStdout += `${line}\n`
      appendOutput(`${line}\n`)
    }
  })

  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (text: string) => {
    state.stderr = (state.stderr + text).slice(-MAX_STDERR_LENGTH)
  })

  const onAbort = (): void => {
    if (state.wasAborted) return
    state.wasAborted = true
    options.onDelta?.({ type: 'status', status: 'cancelled' })
    state.termination = terminateProcessTree(child).then(() => undefined)
  }
  options.abortController.signal.addEventListener('abort', onAbort, { once: true })

  try {
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject)
      child.once('close', (code) => {
        resolve(code)
      })
    })
    await state.termination
    return { state, exitCode }
  } finally {
    options.abortController.signal.removeEventListener('abort', onAbort)
    stdoutLines.close()
    const stderrTail = sanitizeStderrTail(state.stderr)
    if (stderrTail.length > 0) {
      log.warn('[opencode-provider] subprocess stderr tail', {
        agentSessionId: options.mcpEndpoint?.agentSessionId ?? 'unknown',
        stderrTail,
      })
    }
  }
}

interface OpenCodeServerSpec {
  binaryPath: string
  cwd: string
  opencodeArgs: string[]
  agentSessionId: string | undefined
  env: Record<string, string | undefined>
}

interface OpenCodeServer {
  child: OpenCodeChildProcess
  url: Promise<string>
  password: string
  identity: ProviderMcpIdentity
}

function isSqliteLockError(message: string): boolean {
  return /sqlite_busy|database is locked/i.test(message)
}

function waitForOpenCodeServer(child: OpenCodeChildProcess): Promise<string> {
  let output = ''
  return new Promise<string>((resolve, reject) => {
    const fail = (reason: string): void => {
      clearTimeout(timer)
      reject(new Error(`OpenCode server ${reason}: ${output.trim() || 'no output'}`))
    }
    const timer = setTimeout(() => {
      fail('did not start in time')
    }, OPENCODE_SERVER_START_TIMEOUT_MS)
    const collect = (text: string): void => {
      output = (output + text).slice(-MAX_STDERR_LENGTH)
      const url = /listening on (http:\/\/\S+)/.exec(output)?.[1]
      if (url === undefined) return
      clearTimeout(timer)
      child.stdout.off('data', collect)
      child.stderr.off('data', collect)
      child.stdout.resume()
      child.stderr.resume()
      resolve(url)
    }
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', collect)
    child.stderr.on('data', collect)
    child.on('error', (error) => {
      fail(error.message)
    })
    child.once('exit', (code) => {
      fail(`exited with code ${String(code)}`)
    })
  })
}

function spawnOpenCodeServer(spec: OpenCodeServerSpec): Promise<OpenCodeServer> {
  const identity: ProviderMcpIdentity = {
    token: randomBytes(32).toString('base64url'),
    contextId: randomBytes(16).toString('base64url'),
  }
  const password = randomBytes(32).toString('base64url')
  const args = [...spec.opencodeArgs, 'serve', '--hostname', '127.0.0.1', '--port', '0']
  // P0 fix: pass BOTH `OPENCODE_PASSWORD` (OpenCode 2.x / T3 Code) and
  // `OPENCODE_SERVER_PASSWORD` (legacy 1.x / backwards compatibility).
  const child = createOpenCodeProcess(spec.binaryPath, args, spec.cwd, {
    ...spec.env,
    BITSENTRY_MCP_TOKEN: identity.token,
    BITSENTRY_MCP_CONTEXT_ID: identity.contextId,
    OPENCODE_PASSWORD: password,
    OPENCODE_SERVER_PASSWORD: password,
  })
  return Promise.resolve({ child, url: waitForOpenCodeServer(child), password, identity })
}

const borrowOpenCodeServer = createProcessPool<OpenCodeServerSpec, OpenCodeServer>({
  exclusive: true,
  keyFor: (spec) =>
    JSON.stringify([
      spec.binaryPath,
      spec.opencodeArgs,
      spec.cwd,
      spec.agentSessionId ?? null,
      spec.env,
      createCodingAgentsProcessEnv(process.env),
    ]),
  create: (spec) => spawnOpenCodeServer(spec),
  start: async (server, onExit) => {
    server.child.once('exit', onExit)
    await server.url
  },
  close: async (server) => {
    await terminateProcessTree(server.child)
  },
})

function buildOpenCode1Args(
  options: OpenCodeExecutionOptions,
  cwd: string,
  accessLevel: AccessLevel,
): string[] {
  const args = [...(options.opencodeArgs ?? []), 'run', '--format', 'json', '--dir', cwd]
  if (options.model !== undefined && options.model.length > 0) {
    args.push('--model', options.model)
  }
  const variant = getOpenCodeVariant(options.traitValues)
  if (variant !== undefined) args.push('--variant', variant)
  if (accessLevel === 'full-access') args.push('--dangerously-skip-permissions')
  args.push(buildEffectivePrompt(options, accessLevel))
  return args
}

function buildOpenCode2CliArgs(
  options: OpenCodeExecutionOptions,
  accessLevel: AccessLevel,
  serverUrl: string,
  withVariant: boolean,
): string[] {
  const args = [...(options.opencodeArgs ?? []), 'run', '--server', serverUrl, '--format', 'json']
  if (options.model !== undefined && options.model.length > 0) {
    const variant = withVariant ? getOpenCodeVariant(options.traitValues) : undefined
    args.push('--model', variant === undefined ? options.model : `${options.model}#${variant}`)
  }
  if (accessLevel === 'full-access') args.push('--auto')
  args.push(buildEffectivePrompt(options, accessLevel))
  return args
}

function isUnavailableVariantRun(state: OpenCodeExecutionState): boolean {
  return (
    !state.wasAborted &&
    state.output.trim().length === 0 &&
    /variant unavailable/i.test(`${state.jsonErrorMessage ?? ''}\n${state.stderr}`)
  )
}

async function runOpenCode2OverHttp(
  url: string,
  password: string,
  cwd: string,
  options: OpenCodeExecutionOptions,
  accessLevel: AccessLevel,
  hostMcpServerName: string,
  hostToolNames: readonly string[],
): Promise<ProviderExecutionResult> {
  const client = new OpenCode2HttpClient({ baseUrl: url, password, directory: cwd })
  const allowedToolNames = new Set(
    hostToolNames.map((name) => `${hostMcpServerName}_${name}`),
  )
  const promptText = buildEffectivePrompt(options, accessLevel)
  const variant = getOpenCodeVariant(options.traitValues)

  let result = await client.runTurn({
    prompt: promptText,
    model: options.model,
    variant,
    sessionId: options.resumeSessionId,
    accessLevel,
    allowedToolNames,
    abortSignal: options.abortController.signal,
    onDelta: options.onDelta,
  })

  if (result.variantUnavailable === true && variant !== undefined && !options.abortController.signal.aborted) {
    log.warn('[opencode-provider] model has no such variant, retrying with its default', {
      model: options.model ?? null,
      effort: variant,
    })
    result = await client.runTurn({
      prompt: promptText,
      model: options.model,
      variant: undefined,
      sessionId: options.resumeSessionId,
      accessLevel,
      allowedToolNames,
      abortSignal: options.abortController.signal,
      onDelta: options.onDelta,
    })
  }

  return {
    output: result.output,
    sessionId: result.sessionId,
    tokenUsage: result.tokenUsage,
    exitCode: options.abortController.signal.aborted ? -1 : 0,
  }
}

async function acquireOpenCodeServerWithRetry(
  spec: OpenCodeServerSpec,
  signal: AbortSignal,
): Promise<{ lease: ReturnType<typeof borrowOpenCodeServer>; server: OpenCodeServer; url: string }> {
  let lastError: unknown
  for (let attempt = 1; attempt <= OPENCODE_SQLITE_LOCK_RETRIES; attempt += 1) {
    const lease = borrowOpenCodeServer(spec)
    const abortServer = (): void => {
      lease.abort()
    }
    signal.addEventListener('abort', abortServer, { once: true })
    try {
      const server = await lease.ready
      const url = await server.url
      signal.removeEventListener('abort', abortServer)
      return { lease, server, url }
    } catch (error) {
      signal.removeEventListener('abort', abortServer)
      lease.retire()
      await lease.release()
      lastError = error
      if (signal.aborted || !isSqliteLockError(String(error)) || attempt >= OPENCODE_SQLITE_LOCK_RETRIES) {
        throw error
      }
      log.warn('[opencode-provider] OpenCode server SQLite busy on startup; retrying', { attempt })
      await new Promise((resolve) => setTimeout(resolve, OPENCODE_SQLITE_LOCK_RETRY_MS))
    }
  }
  throw lastError instanceof Error ? lastError : new Error('Failed to start OpenCode server')
}

async function executeOpenCode2(
  options: OpenCodeExecutionOptions,
  binaryPath: string,
  cwd: string,
  accessLevel: AccessLevel,
): Promise<ProviderExecutionResult> {
  const endpoint = options.mcpEndpoint
  const serverName = options.hostMcpServerName ?? 'bitsentry'
  const hostToolNames = options.hostToolNames ?? []
  const env = createOpenCode2Env(endpoint, accessLevel, serverName, hostToolNames)
  delete env.BITSENTRY_MCP_TOKEN
  delete env.BITSENTRY_MCP_CONTEXT_ID

  const { signal } = options.abortController
  let lease: ReturnType<typeof borrowOpenCodeServer> | undefined
  let abortServer: (() => void) | undefined
  let unbind: (() => void) | undefined

  try {
    const acquired = await acquireOpenCodeServerWithRetry(
      {
        binaryPath,
        cwd,
        opencodeArgs: options.opencodeArgs ?? [],
        agentSessionId: endpoint?.agentSessionId,
        env,
      },
      signal,
    )
    lease = acquired.lease
    const { server, url } = acquired
    if (signal.aborted) return { output: '', exitCode: -1 }

    unbind = endpoint?.bindIdentity(server.identity)
    const transport = options.transport ?? 'auto'
    const shouldUseHttp =
      transport === 'http' ||
      (transport === 'auto' &&
        (await new OpenCode2HttpClient({ baseUrl: url, password: server.password }).probeInfo(
          undefined,
          signal,
        )) !== null)

    if (signal.aborted) return { output: '', exitCode: -1 }

    if (shouldUseHttp) {
      // HTTP transport aborts gracefully via `POST /api/session/:id/interrupt` so
      // the pooled server stays warm for the next turn.
      return await runOpenCode2OverHttp(
        url,
        server.password,
        cwd,
        options,
        accessLevel,
        serverName,
        hostToolNames,
      )
    }

    abortServer = (): void => {
      lease?.abort()
    }
    signal.addEventListener('abort', abortServer, { once: true })

    const runTurn = (withVariant: boolean) =>
      runOpenCodeProcess(
        binaryPath,
        buildOpenCode2CliArgs(options, accessLevel, url, withVariant),
        cwd,
        { OPENCODE_PASSWORD: server.password },
        options,
        accessLevel,
      )

    options.onDelta?.({ type: 'status', status: 'started' })
    let run = await runTurn(true)
    if (isUnavailableVariantRun(run.state)) {
      if (signal.aborted) {
        options.onDelta?.({ type: 'status', status: 'cancelled' })
        return { output: '', exitCode: -1 }
      }
      log.warn('[opencode-provider] model has no such variant, retrying with its default', {
        model: options.model ?? null,
        effort: getOpenCodeVariant(options.traitValues) ?? null,
      })
      run = await runTurn(false)
    }
    return finalizeOpenCodeResult(run.state, run.exitCode, options, accessLevel)
  } catch (error) {
    if (signal.aborted) return { output: '', exitCode: -1 }
    lease?.retire()
    throw error
  } finally {
    if (abortServer !== undefined) signal.removeEventListener('abort', abortServer)
    unbind?.()
    if (lease !== undefined) await lease.release()
  }
}

export async function executeOpenCode(
  options: OpenCodeExecutionOptions,
): Promise<ProviderExecutionResult> {
  if (options.abortController.signal.aborted) {
    return { output: '', exitCode: -1 }
  }

  const cwd = options.cwd ?? os.tmpdir()
  const accessLevel = resolveAccessLevel(options.accessLevel, options.mcpEndpoint !== undefined)
  const binaryPath = resolveOpenCodeWindowsBinary(options.binaryPath)
  const isOpenCode2 = (await getOpenCodeMajorVersion(binaryPath)) >= 2
  if (options.abortController.signal.aborted) {
    return { output: '', exitCode: -1 }
  }

  if (isOpenCode2) {
    return executeOpenCode2(options, binaryPath, cwd, accessLevel)
  }

  const serverName = options.hostMcpServerName ?? 'bitsentry'
  const hostToolNames = options.hostToolNames ?? []
  const config = await createOpenCodeMcpConfig(
    options.mcpEndpoint,
    accessLevel,
    serverName,
    hostToolNames,
  )
  const env = {
    ...createOpenCodePermissionEnv(
      accessLevel,
      options.mcpEndpoint === undefined ? {} : buildOpenCodeHostToolPermissions(serverName, hostToolNames),
    ),
    ...options.mcpEndpoint?.env,
    ...(config === undefined ? {} : { OPENCODE_CONFIG: config.path }),
  }
  options.onDelta?.({ type: 'status', status: 'started' })
  try {
    const run = await runOpenCodeProcess(
      binaryPath,
      buildOpenCode1Args(options, cwd, accessLevel),
      cwd,
      env,
      options,
      accessLevel,
    )
    return finalizeOpenCodeResult(run.state, run.exitCode, options, accessLevel)
  } finally {
    if (config !== undefined) await rm(config.directory, { recursive: true, force: true })
  }
}
