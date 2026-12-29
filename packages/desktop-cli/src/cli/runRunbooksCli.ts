import process from 'process'
import os from 'os'
import path from 'path'
import { access, mkdtemp, open, readFile, rm, writeFile } from 'fs/promises'
import {
  spawn,
  type ChildProcess,
  type SpawnOptions,
} from 'child_process'

import {
  createDesktopNodeConnectorRuntimeService,
  resolveConnectorInstallPath,
  resolveDesktopConnectorDirectories,
} from '@bitsentry-ce/core/features/connectors/node'
import {
  fetchConnectorIndex,
  installConnectorFromIndex as installIndexedConnector,
} from '@bitsentry-ce/core/features/connectors/desktop-connector-index'
import type { ErrorSourceType } from '@bitsentry-ce/core/features/error-sources'
import type {
  RunbookExecutionSnapshot,
  RunbookExportArtifactV1,
  RunbookImportOptions,
  RunbookImportSummary,
} from '@bitsentry-ce/core/features/runbooks'
import type { RunbookRecord } from '@bitsentry-ce/core/features/runbooks/desktop-runbook-ce.types'
import type {
  DesktopConnectorDescriptor,
  DesktopConnectorFieldDefinition,
  DesktopConnectorStoredAuthRecord,
  DesktopConnectorStoredAuthStore,
  DesktopConnectorStoredAuthValue,
} from '@bitsentry-ce/core/features/connectors'
import type { JsonObject } from '@bitsentry-ce/core/shared/json'

import { LocalConnectorCredentialsStore } from '../runtime/connector-credentials-store'
import { getRuntimeUserDataPath } from '../runtime/runtime-paths'

export type RunbookCliCredentialOptions = {
  createConnectorCredentialsStore?: (
    userDataPath?: string,
  ) => DesktopConnectorStoredAuthStore
}

type ParsedArgs = RunbookCliCredentialOptions & {
  positionals: string[]
  flags: Map<string, string[]>
}

export interface RunbookCliExecuteInput {
  runbookId: string
  parameterValues?: Record<string, string>
  incidentThreadId?: string
  triggerContext?: {
    entrypoint: 'runbooks' | 'incident_detail' | 'incident_workspace' | 'diagnosis'
    needId?: string
    needLabel?: string
    sourceId?: string
    sourceName?: string
    sourceType?: ErrorSourceType
    incidentThreadId?: string
  }
}

export interface RunbookCliRuntime {
  destroy(): Promise<void>
  listRunbooks(): Promise<RunbookRecord[]>
  deleteRunbook(runbookId: string): Promise<{ ok: true }>
  exportRunbooks(runbookIds: string[], includeGlobals?: boolean): Promise<RunbookExportArtifactV1>
  exportRunbooksToFile(
    filePath: string,
    runbookIds: string[],
    includeGlobals?: boolean,
  ): Promise<{ ok: true; filePath: string; count: number }>
  importRunbooksFromFile(filePath: string, options?: RunbookImportOptions): Promise<RunbookImportSummary>
  executeRunbook(
    input: RunbookCliExecuteInput,
  ): Promise<{ executionId: string; resultId: string }>
  getExecution(executionId: string): Promise<RunbookExecutionSnapshot | null>
  cancelExecution(executionId: string): Promise<void>
  waitForExecution(
    executionId: string,
    options?: { pollIntervalMs?: number; timeoutMs?: number },
  ): Promise<RunbookExecutionSnapshot | null>
}

export interface RunbookCliRuntimeOptions {
  userDataPath?: string
  staleHeartbeatGraceMs?: number
}

export type RunbookCliRuntimeFactory = (
  options?: RunbookCliRuntimeOptions,
) => Promise<RunbookCliRuntime>

export type DetachedWorkerSpawn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess

type RunbookImportConflictPolicy = 'duplicate' | 'skip' | 'overwrite'
type RunbooksCommandContext = {
  runtime: RunbookCliRuntime
  args: ParsedArgs
  asJson: boolean
}
type RunbooksCommandHandler = (context: RunbooksCommandContext) => Promise<void>
type ConnectorCommandContext = {
  args: ParsedArgs
  asJson: boolean
}
type ConnectorCommandHandler = (context: ConnectorCommandContext) => void | Promise<void>
type CliScope = 'runbooks' | 'connector'
type ResolvedCliCommand = {
  scope: CliScope
  command: string
}

// A detached worker may need to wait for a concurrent CLI process to release
// the shared local execution host before it can publish startup metadata.
const DETACHED_EXECUTION_START_TIMEOUT_MS = 45_000
const DETACHED_EXECUTION_START_POLL_MS = 50

function parseFlagToken(token: string): { key: string; inlineValue?: string } | null {
  const inlineSeparator = token.indexOf('=', 2)
  let rawKey = token.slice(2)
  let inlineValue: string | undefined
  if (inlineSeparator >= 0) {
    rawKey = token.slice(2, inlineSeparator)
    inlineValue = token.slice(inlineSeparator + 1)
  }

  const key = rawKey.trim()
  if (key === '') {
    return null
  }

  return { key, inlineValue }
}

function addFlagValue(flags: Map<string, string[]>, key: string, value: string): void {
  const existing = flags.get(key) ?? []
  existing.push(value)
  flags.set(key, existing)
}

function readSeparatedFlagValue(argv: string[], index: number) {
  const next = argv[index + 1]
  if (index + 1 < argv.length && !next.startsWith('--')) {
    return { value: next, nextIndex: index + 1 }
  }

  return { value: 'true', nextIndex: index }
}

function parseArgv(argv: string[]): ParsedArgs {
  const positionals: string[] = []
  const flags = new Map<string, string[]>()

  let consumedThroughIndex = -1
  for (const [index, token] of argv.entries()) {
    if (index <= consumedThroughIndex) {
      continue
    }
    if (!token.startsWith('--')) {
      positionals.push(token)
      continue
    }

    const parsedFlag = parseFlagToken(token)
    if (parsedFlag === null) {
      continue
    }

    if (parsedFlag.inlineValue !== undefined) {
      addFlagValue(flags, parsedFlag.key, parsedFlag.inlineValue)
      continue
    }

    const separated = readSeparatedFlagValue(argv, index)
    addFlagValue(flags, parsedFlag.key, separated.value)
    consumedThroughIndex = separated.nextIndex
  }

  return { positionals, flags }
}

function getFlag(args: ParsedArgs, key: string): string | undefined {
  return args.flags.get(key)?.at(-1)
}

function getFlagValues(args: ParsedArgs, key: string): string[] {
  return args.flags.get(key) ?? []
}

function hasFlag(args: ParsedArgs, key: string): boolean {
  return args.flags.has(key)
}

function requiredFlag(args: ParsedArgs, key: string): string {
  const value = getFlag(args, key)
  if (value === undefined || value === '' || value === 'true') {
    throw new Error(`Missing required flag --${key}`)
  }
  return value
}

function parseBooleanFlag(args: ParsedArgs, key: string): boolean {
  return hasFlag(args, key) && getFlag(args, key) !== 'false'
}

function parseIntegerFlag(args: ParsedArgs, key: string): number | undefined {
  const value = getFlag(args, key)
  if (value === undefined || value === '' || value === 'true') {
    return undefined
  }

  const parsed = Number.parseInt(value, 10)
  if (!Number.isFinite(parsed)) {
    throw new Error(`Invalid integer for --${key}: ${value}`)
  }
  return parsed
}

function parseParameterValues(args: ParsedArgs): Record<string, string> | undefined {
  const entries = getFlagValues(args, 'param')
  if (entries.length === 0) {
    return undefined
  }

  const values: Record<string, string> = {}
  for (const entry of entries) {
    const separator = entry.indexOf('=')
    if (separator <= 0) {
      throw new Error(`Invalid --param value "${entry}". Expected key=value.`)
    }
    const key = entry.slice(0, separator).trim()
    const value = entry.slice(separator + 1)
    if (key === '') {
      throw new Error(`Invalid --param value "${entry}". Expected key=value.`)
    }
    values[key] = value
  }

  return values
}

function parseJsonObjectFlag(args: ParsedArgs, key: string): JsonObject {
  const value = getFlag(args, key)
  if (value === undefined || value === '' || value === 'true') {
    return {}
  }

  const parsed = JSON.parse(value) as unknown
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`--${key} must be a JSON object`)
  }

  return parsed as JsonObject
}

function printHelp(): void {
  process.stdout.write(`bitsentry CLI

Usage:
  bitsentry runbooks list [--json]
  bitsentry runbooks execute --runbook-id <id> [--param key=value]... [--wait] [--timeout-ms <ms>] [--json]
  bitsentry runbooks get-execution --execution-id <id> [--json]
  bitsentry runbooks cancel --execution-id <id> [--json]
  bitsentry runbooks delete --runbook-id <id> [--json]
  bitsentry runbooks export --runbook-id <id> [--runbook-id <id> ...] [--include-globals] [--output <file>] [--json]
  bitsentry runbooks import --file <path> [--conflict-policy duplicate|skip|overwrite] [--preserve-ids] [--include-globals] [--dry-run] [--json]
  bitsentry connector list [--connector-dir <path>] [--json]
  bitsentry connector info <name> [--index-url <url>] [--connector-dir <path>] [--json]
  bitsentry connector install <name> [--index-url <url>] [--connector-dir <path>] [--json]
  bitsentry connector update <name> [--index-url <url>] [--connector-dir <path>] [--json]
  bitsentry connector remove <name> [--connector-dir <path>] [--user-data-dir <path>] [--json]
  bitsentry connector configure <name> --auth-json <json> [--user-data-dir <path>] [--json]
  bitsentry connector show-config <name> [--reveal-secrets] [--user-data-dir <path>] [--json]
  bitsentry connector clear-config <name> [--user-data-dir <path>] [--json]
  bitsentry connector execute --connector-id <id> --action-id <id> [--auth-json <json>] [--input-json <json>] [--connector-dir <path>] [--json]

Global flags:
  --user-data-dir <path>   Override the desktop user-data directory.
  --connector-dir <path>      Add a BitSentry connector install/discovery directory.
  --index-url <url>        Override the first-party connector index URL.
  --json                   Print machine-readable JSON output.

Exit codes:
  0  The command worked. With "runbooks execute --wait": the run completed.
  1  The command did not work, or the run was refused and did not start.
  2  The run failed, or it was interrupted.
  3  The run was cancelled.
  4  The run timed out: --timeout-ms passed and it still runs, or its idle timeout stopped it.
Codes 2, 3 and 4 come only from "runbooks execute --wait". Without --wait, 0 means that the run started.
`)
}

function printOutput(value: unknown, asJson: boolean): void {
  if (asJson) {
    process.stdout.write(`${JSON.stringify(value, null, 2)}\n`)
    return
  }

  if (typeof value === 'string') {
    process.stdout.write(`${value}\n`)
    return
  }

  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`)
}

/** `runbooks execute --wait` ends with these codes. printHelp and the README explain them. */
const EXECUTION_EXIT_CODES = new Map<string | undefined, number>([
  ['completed', 0],
  ['failed', 2],
  ['cancelled', 3],
  ['running', 4],
])

function getExecutionExitCode(execution: RunbookExecutionSnapshot | null): number {
  if (execution?.completionReason === 'idle_timeout') return 4
  return EXECUTION_EXIT_CODES.get(execution?.status) ?? 1
}

function buildForwardedArgs(args: ParsedArgs): string[] {
  const forwarded: string[] = []

  for (const [key, values] of args.flags.entries()) {
    if (key === 'json' || key === 'wait') {
      continue
    }

    for (const value of values) {
      if (value === 'true') {
        forwarded.push(`--${key}`)
      } else {
        forwarded.push(`--${key}`, value)
      }
    }
  }

  return forwarded
}

async function startDetachedExecution(
  args: ParsedArgs,
  spawnProcess: DetachedWorkerSpawn,
): Promise<{ executionId: string; resultId: string; detached: boolean; workerPid: number }> {
  const cliScriptPath = path.resolve(process.argv[1] ?? '')

  const handshakeDir = await mkdtemp(path.join(os.tmpdir(), 'bitsentry-cli-exec.'))
  const startupFile = path.join(handshakeDir, 'startup.json')
  const workerErrorFile = path.join(handshakeDir, 'worker.stderr')
  const workerErrorHandle = await open(workerErrorFile, 'w')
  const detached = true
  let child: ChildProcess
  try {
    child = spawnProcess(
      process.execPath,
      [
        cliScriptPath,
        'runbooks',
        'execute-worker',
        ...buildForwardedArgs(args),
        '--startup-file',
        startupFile,
      ],
      {
        detached,
        stdio: ['ignore', 'ignore', workerErrorHandle.fd],
        windowsHide: process.platform === 'win32',
        env: {
          ...process.env,
        },
      },
    )
  } finally {
    await workerErrorHandle.close()
  }

  child.unref()

  try {
    const started = await waitForDetachedExecutionStart(child, startupFile, workerErrorFile)
    return {
      ...started,
      detached,
      workerPid: child.pid ?? -1,
    }
  } finally {
    await rm(handshakeDir, { recursive: true, force: true }).catch(() => {})
  }
}

async function waitForDetachedExecutionStart(
  child: ChildProcess,
  startupFile: string,
  workerErrorFile: string,
): Promise<{ executionId: string; resultId: string }> {
  const deadline = Date.now() + DETACHED_EXECUTION_START_TIMEOUT_MS

  while (Date.now() < deadline) {
    const started = await readDetachedExecutionStartFile(startupFile)
    if (started !== null) {
      return started
    }

    if (child.exitCode !== null) {
      // The worker may have published startup metadata after the first read.
      const finalStarted = await readDetachedExecutionStartFile(startupFile)
      if (finalStarted !== null) {
        return finalStarted
      }
      const workerError = await readFile(workerErrorFile, 'utf-8').catch(() => '')
      const detail = workerError.trim()
      throw new Error(
        `Detached execution worker exited before startup (code=${String(child.exitCode)})${
          detail === '' ? '' : `: ${detail}`
        }`,
      )
    }

    await new Promise((resolve) => setTimeout(resolve, DETACHED_EXECUTION_START_POLL_MS))
  }

  throw new Error('Detached execution worker did not report startup metadata in time')
}

async function readDetachedExecutionStartFile(
  startupFile: string,
): Promise<{ executionId: string; resultId: string } | null> {
  try {
    await access(startupFile)
  } catch {
    return null
  }

  try {
    const raw = await readFile(startupFile, 'utf-8')
    const parsed = JSON.parse(raw) as {
      executionId?: unknown
      resultId?: unknown
    }

    if (
      typeof parsed.executionId !== 'string' ||
      typeof parsed.resultId !== 'string'
    ) {
      throw new Error('Detached execution worker wrote invalid startup metadata')
    }

    return {
      executionId: parsed.executionId,
      resultId: parsed.resultId,
    }
  } catch (error) {
    if (error instanceof SyntaxError) {
      return null
    }
    throw error
  }
}

async function createRuntimeFromArgs(
  createRuntime: RunbookCliRuntimeFactory,
  args: ParsedArgs,
): Promise<RunbookCliRuntime> {
  return createRuntime({
    userDataPath: getFlag(args, 'user-data-dir'),
  })
}

async function runExecuteWorkerCommand(
  createRuntime: RunbookCliRuntimeFactory,
  args: ParsedArgs,
): Promise<void> {
  const runtime = await createRuntimeFromArgs(createRuntime, args)
  try {
    const execution = await runtime.executeRunbook({
      runbookId: requiredFlag(args, 'runbook-id'),
      parameterValues: parseParameterValues(args),
    })

    const startupFile = getFlag(args, 'startup-file')
    if (startupFile !== undefined && startupFile !== '') {
      await writeFile(
        startupFile,
        JSON.stringify({
          executionId: execution.executionId,
          resultId: execution.resultId,
        }),
        'utf-8',
      )
    }

    await runtime.waitForExecution(execution.executionId)
  } finally {
    await runtime.destroy()
  }
}

async function runExecuteCommand(
  createRuntime: RunbookCliRuntimeFactory,
  args: ParsedArgs,
  asJson: boolean,
  spawnProcess: DetachedWorkerSpawn,
): Promise<void> {
  const execution = await startDetachedExecution(args, spawnProcess)
  if (!parseBooleanFlag(args, 'wait')) {
    printOutput(execution, asJson)
    return
  }

  const runtime = await createRuntimeFromArgs(createRuntime, args)
  try {
    const finalExecution = await runtime.waitForExecution(
      execution.executionId,
      { timeoutMs: parseIntegerFlag(args, 'timeout-ms') },
    )
    printOutput({
      executionId: execution.executionId,
      resultId: execution.resultId,
      timedOut: finalExecution?.status === 'running',
      execution: finalExecution,
    }, asJson)
    process.exitCode = getExecutionExitCode(finalExecution)
  } finally {
    await runtime.destroy()
  }
}

async function handleListCommand({ runtime, asJson }: RunbooksCommandContext): Promise<void> {
  const runbooks = await runtime.listRunbooks()
  printOutput(runbooks, asJson)
}

async function handleGetExecutionCommand({
  runtime,
  args,
  asJson,
}: RunbooksCommandContext): Promise<void> {
  const execution = await runtime.getExecution(
    requiredFlag(args, 'execution-id'),
  )
  printOutput(execution, asJson)
}

async function handleCancelCommand({
  runtime,
  args,
  asJson,
}: RunbooksCommandContext): Promise<void> {
  const executionId = requiredFlag(args, 'execution-id')
  await runtime.cancelExecution(executionId)
  const execution = await runtime.getExecution(executionId)
  printOutput({
    executionId,
    status: execution?.status ?? 'unknown',
    execution,
  }, asJson)
}

async function handleDeleteCommand({
  runtime,
  args,
  asJson,
}: RunbooksCommandContext): Promise<void> {
  const result = await runtime.deleteRunbook(requiredFlag(args, 'runbook-id'))
  printOutput(result, asJson)
}

async function handleExportCommand({
  runtime,
  args,
  asJson,
}: RunbooksCommandContext): Promise<void> {
  const runbookIds = getFlagValues(args, 'runbook-id')
  if (runbookIds.length === 0) {
    throw new Error('At least one --runbook-id is required for export')
  }

  process.stderr.write('Logins and secret values are not in the export. Type them again after you import it.\n')
  const includeGlobals = parseBooleanFlag(args, 'include-globals')
  const outputPath = getFlag(args, 'output')
  if (outputPath !== undefined && outputPath !== '') {
    const result = await runtime.exportRunbooksToFile(
      path.resolve(outputPath),
      runbookIds,
      includeGlobals,
    )
    printOutput(result, asJson)
    return
  }

  const artifact = await runtime.exportRunbooks(runbookIds, includeGlobals)
  printOutput(artifact, true)
}

function parseConflictPolicy(args: ParsedArgs): RunbookImportConflictPolicy | undefined {
  const value = getFlag(args, 'conflict-policy')
  if (value === undefined || value === '') {
    return undefined
  }

  switch (value) {
    case 'duplicate':
    case 'skip':
    case 'overwrite':
      return value
    default:
      throw new Error(`Unsupported conflict policy "${value}"`)
  }
}

async function handleImportCommand({
  runtime,
  args,
  asJson,
}: RunbooksCommandContext): Promise<void> {
  const filePath = path.resolve(requiredFlag(args, 'file'))
  const summary = await runtime.importRunbooksFromFile(filePath, {
    conflictPolicy: parseConflictPolicy(args),
    preserveIds: parseBooleanFlag(args, 'preserve-ids'),
    includeGlobals: parseBooleanFlag(args, 'include-globals'),
    dryRun: parseBooleanFlag(args, 'dry-run'),
  })
  printOutput(summary, asJson)
}

function resolveConfiguredUserDataDirectory(args: ParsedArgs): string | undefined {
  const userDataDirectory = getFlag(args, 'user-data-dir')
  if (
    userDataDirectory !== undefined &&
    userDataDirectory !== '' &&
    userDataDirectory !== 'true'
  ) {
    return path.resolve(userDataDirectory)
  }

  return undefined
}

function resolveUserConnectorDirectory(args: ParsedArgs): string {
  const explicitConnectorDirectory = getFlag(args, 'connector-dir')
  if (
    explicitConnectorDirectory !== undefined &&
    explicitConnectorDirectory !== '' &&
    explicitConnectorDirectory !== 'true'
  ) {
    return path.resolve(explicitConnectorDirectory)
  }

  const userDataDirectory = resolveConfiguredUserDataDirectory(args)
  return path.join(userDataDirectory ?? getRuntimeUserDataPath(), 'connectors')
}

function createConnectorRuntime(args: ParsedArgs) {
  const installRoot = resolveUserConnectorDirectory(args)
  const userDataDirectory = resolveConfiguredUserDataDirectory(args)
  const authStore =
    args.createConnectorCredentialsStore?.(userDataDirectory) ??
    new LocalConnectorCredentialsStore(userDataDirectory)
  const localConnectorDirectories = resolveDesktopConnectorDirectories([installRoot])

  return {
    runtime: createDesktopNodeConnectorRuntimeService(localConnectorDirectories, authStore),
    authStore,
    installRoot,
  }
}

function normalizeCliStoredAuthValue(
  field: DesktopConnectorFieldDefinition,
  value: unknown,
): DesktopConnectorStoredAuthValue | undefined {
  if (value === undefined) {
    return undefined
  }

  switch (field.type) {
    case 'boolean':
      return normalizeCliBooleanAuthValue(field, value)
    case 'number':
      return normalizeCliNumberAuthValue(field, value)
    case 'string_array':
      return normalizeCliStringArrayAuthValue(field, value)
    case 'json':
      return JSON.parse(JSON.stringify(value)) as DesktopConnectorStoredAuthValue
    default:
      return normalizeCliStringAuthValue(field, value)
  }
}

function normalizeCliBooleanAuthValue(field: DesktopConnectorFieldDefinition, value: unknown): boolean {
  if (typeof value === 'boolean') return value
  if (value === 'true') return true
  if (value === 'false') return false
  throw new Error(`Auth field "${field.key}" must be a boolean`)
}

function normalizeCliNumberAuthValue(field: DesktopConnectorFieldDefinition, value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim().length > 0) {
    const numeric = Number(value)
    if (Number.isFinite(numeric)) return numeric
  }
  throw new Error(`Auth field "${field.key}" must be a number`)
}

function normalizeCliStringArrayAuthValue(field: DesktopConnectorFieldDefinition, value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string').map((item) => item.trim()).filter((item) => item.length > 0)
  if (typeof value === 'string') return value.split(/\r?\n|,/).map((item) => item.trim()).filter((item) => item.length > 0)
  throw new Error(`Auth field "${field.key}" must be a string array`)
}

function normalizeCliStringAuthValue(field: DesktopConnectorFieldDefinition, value: unknown): string {
  if (typeof value !== 'string') throw new Error(`Auth field "${field.key}" must be a string`)
  if (field.enumValues !== undefined && !field.enumValues.includes(value)) {
    throw new Error(`Auth field "${field.key}" must be one of: ${field.enumValues.join(', ')}`)
  }
  return value
}

function normalizeCliStoredAuth(
  connector: DesktopConnectorDescriptor,
  rawValues: JsonObject,
): DesktopConnectorStoredAuthRecord {
  const normalized: DesktopConnectorStoredAuthRecord = {}
  const fieldsByKey = new Map(connector.auth.fields.map((field) => [field.key, field]))

  for (const [key, value] of Object.entries(rawValues)) {
    const field = fieldsByKey.get(key)
    if (field === undefined) {
      continue
    }

    const normalizedValue = normalizeCliStoredAuthValue(field, value)
    if (normalizedValue !== undefined) {
      normalized[key] = normalizedValue
    }
  }

  return normalized
}

function redactStoredAuth(
  connector: DesktopConnectorDescriptor,
  values: DesktopConnectorStoredAuthRecord,
  revealSecrets: boolean,
): DesktopConnectorStoredAuthRecord {
  if (revealSecrets) {
    return values
  }

  const secretKeys = new Set(
    connector.auth.fields
      .filter((field) => field.secret === true)
      .map((field) => field.key),
  )
  const redacted: DesktopConnectorStoredAuthRecord = {}
  for (const [key, value] of Object.entries(values)) {
    if (secretKeys.has(key)) {
      redacted[key] = '********'
      continue
    }

    redacted[key] = value
  }

  return redacted
}

function readConnectorName(args: ParsedArgs): string {
  const name = args.positionals.at(2)
  if (name === undefined || name.trim().length === 0) {
    throw new Error('Connector name is required')
  }

  return name.trim()
}

function handleConnectorListCommand({ args, asJson }: ConnectorCommandContext): void {
  const { runtime } = createConnectorRuntime(args)
  printOutput(runtime.listConnectors(), asJson)
}

async function handleConnectorInfoCommand({ args, asJson }: ConnectorCommandContext): Promise<void> {
  const { runtime } = createConnectorRuntime(args)
  const connectorName = readConnectorName(args)
  const connector = runtime.getConnector(connectorName)
  if (connector !== null) {
    printOutput(connector, asJson)
    return
  }

  const index = await fetchConnectorIndex(getFlag(args, 'index-url'))
  const entry = index.entries.find((candidate) => candidate.name === connectorName)
  if (entry === undefined) {
    throw new Error(`Connector "${connectorName}" was not found in the first-party index`)
  }

  printOutput({
    ...entry,
    indexUrl: index.indexUrl,
    installed: false,
  }, asJson)
}

async function installConnectorFromIndex(
  args: ParsedArgs,
  connectorName: string,
) {
  if (hasFlag(args, 'version')) {
    throw new Error('Connector versioning is not supported in v1')
  }

  const { runtime, installRoot } = createConnectorRuntime(args)
  return installIndexedConnector({
    runtime,
    name: connectorName,
    indexUrl: getFlag(args, 'index-url'),
    installRoot,
  })
}

async function handleConnectorInstallCommand({ args, asJson }: ConnectorCommandContext): Promise<void> {
  printOutput(await installConnectorFromIndex(args, readConnectorName(args)), asJson)
}

async function handleConnectorRemoveCommand({ args, asJson }: ConnectorCommandContext): Promise<void> {
  const connectorId = readConnectorName(args)
  const { authStore, installRoot } = createConnectorRuntime(args)
  await rm(resolveConnectorInstallPath(installRoot, connectorId), { recursive: true, force: true })
  await authStore.clear(connectorId)
  printOutput({
    connectorId,
    removed: true,
  }, asJson)
}

async function handleConnectorConfigureCommand({ args, asJson }: ConnectorCommandContext): Promise<void> {
  const { runtime, authStore } = createConnectorRuntime(args)
  const connectorId = readConnectorName(args)
  const connector = runtime.getConnector(connectorId)
  if (connector === null) {
    throw new Error(`Unknown connector "${connectorId}"`)
  }

  const configured = normalizeCliStoredAuth(connector, parseJsonObjectFlag(args, 'auth-json'))
  const stored = await authStore.set(connectorId, configured)
  printOutput({
    connectorId,
    updatedKeys: Object.keys(stored),
  }, asJson)
}

async function handleConnectorShowConfigCommand({ args, asJson }: ConnectorCommandContext): Promise<void> {
  const { runtime, authStore } = createConnectorRuntime(args)
  const connectorId = readConnectorName(args)
  const connector = runtime.getConnector(connectorId)
  if (connector === null) {
    throw new Error(`Unknown connector "${connectorId}"`)
  }

  const stored = await authStore.get(connectorId)
  printOutput({
    connectorId,
    values: redactStoredAuth(connector, stored, parseBooleanFlag(args, 'reveal-secrets')),
  }, asJson)
}

async function handleConnectorClearConfigCommand({ args, asJson }: ConnectorCommandContext): Promise<void> {
  const { authStore } = createConnectorRuntime(args)
  const connectorId = readConnectorName(args)
  await authStore.clear(connectorId)
  printOutput({
    connectorId,
    cleared: true,
  }, asJson)
}

async function handleConnectorExecuteCommand({ args, asJson }: ConnectorCommandContext): Promise<void> {
  const { runtime } = createConnectorRuntime(args)
  const result = await runtime.executeAction({
    connectorId: requiredFlag(args, 'connector-id'),
    actionId: requiredFlag(args, 'action-id'),
    auth: parseJsonObjectFlag(args, 'auth-json'),
    input: parseJsonObjectFlag(args, 'input-json'),
  })

  printOutput(result, asJson)
}

const runbooksCommandHandlers = new Map<string, RunbooksCommandHandler>([
  ['list', handleListCommand],
  ['get-execution', handleGetExecutionCommand],
  ['cancel', handleCancelCommand],
  ['delete', handleDeleteCommand],
  ['export', handleExportCommand],
  ['import', handleImportCommand],
])

const connectorCommandHandlers = new Map<string, ConnectorCommandHandler>([
  ['list', handleConnectorListCommand],
  ['info', handleConnectorInfoCommand],
  ['install', handleConnectorInstallCommand],
  ['update', handleConnectorInstallCommand],
  ['remove', handleConnectorRemoveCommand],
  ['configure', handleConnectorConfigureCommand],
  ['show-config', handleConnectorShowConfigCommand],
  ['clear-config', handleConnectorClearConfigCommand],
  ['execute', handleConnectorExecuteCommand],
])

function resolveCliCommand(args: ParsedArgs): ResolvedCliCommand | null {
  const scope = args.positionals.at(0)
  const command = args.positionals.at(1)

  if (scope === undefined || scope === '' || scope === 'help' || scope === '--help') {
    return null
  }

  if (scope !== 'runbooks' && scope !== 'connector') {
    throw new Error(`Unsupported scope "${scope}". Available scopes: runbooks, connector.`)
  }

  if (command === undefined || command === '') {
    return null
  }

  return { scope, command }
}

export async function runRunbooksCli(
  createRuntime: RunbookCliRuntimeFactory,
  argv = process.argv,
  credentialOptions: RunbookCliCredentialOptions = {},
  spawnProcess: DetachedWorkerSpawn = spawn,
): Promise<void> {
  const args = { ...parseArgv(argv.slice(2)), ...credentialOptions }
  const resolvedCommand = resolveCliCommand(args)
  if (resolvedCommand === null) {
    printHelp()
    return
  }

  const asJson = parseBooleanFlag(args, 'json')
  if (resolvedCommand.scope === 'connector') {
    const handler = connectorCommandHandlers.get(resolvedCommand.command)
    if (handler === undefined) {
      throw new Error(`Unsupported connector command "${resolvedCommand.command}"`)
    }

    await handler({ args, asJson })
    return
  }

  const { command } = resolvedCommand
  if (command === 'execute-worker') {
    await runExecuteWorkerCommand(createRuntime, args)
    return
  }

  if (command === 'execute') {
    await runExecuteCommand(createRuntime, args, asJson, spawnProcess)
    return
  }

  const handler = runbooksCommandHandlers.get(command)
  if (handler === undefined) {
    throw new Error(`Unsupported runbooks command "${command}"`)
  }

  const runtime = await createRuntimeFromArgs(createRuntime, args)
  try {
    await handler({ runtime, args, asJson })
  } finally {
    await runtime.destroy()
  }
}
