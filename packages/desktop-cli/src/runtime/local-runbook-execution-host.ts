import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { chmod, link, mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'

import type { RunbookCliRuntime } from '../cli/runRunbooksCli.js'
import { getRuntimeUserDataPath } from './runtime-paths.js'

export const LOCAL_RUNBOOK_EXECUTION_HOST_VERSION = 1 as const

const MAX_PROTOCOL_LINE_BYTES = 1_000_000
const CONNECTION_TIMEOUT_MS = 5_000
const METADATA_FILE_NAME = 'runbook-execution-host.json'
const OWNERSHIP_LOCK_FILE_NAME = 'runbook-execution-host.lock'
const HOST_METADATA_RETRY_DELAY_MS = 50
const HOST_HANDOFF_RETRY_WINDOW_MS = 1_000
const HOST_ACQUISITION_TIMEOUT_MS = 30_000
const HOST_STARTUP_STALE_MS = 5_000
const EXECUTION_HANDOFF_GRACE_MS = 1_000
const OWNERSHIP_LOCK_ACQUISITION_ATTEMPTS = 5
const OWNERSHIP_LOCK_RETRY_DELAY_MS = 10

type HostMethod =
  | 'ping'
  | 'listRunbooks'
  | 'deleteRunbook'
  | 'exportRunbooks'
  | 'exportRunbooksToFile'
  | 'importRunbooksFromFile'
  | 'executeRunbook'
  | 'getExecution'
  | 'cancelExecution'
  | 'waitForExecution'

type HostRequest = {
  version: number
  token: string
  id: string
  method: HostMethod
  args: unknown[]
}

type HostResponse = {
  id: string
  result?: unknown
  error?: string
}

type HostRequestContext = {
  requestId: string
  method: HostMethod
  phase: 'connect' | 'write' | 'wait-response' | 'remote-response'
  pid: number
  requestWasSent: boolean
  errno?: string
  syscall?: 'connect' | 'write' | 'read'
}

const hostRequestContext = Symbol('local-runbook-host-request')

type HostConnectionError = Error & {
  readonly requestWasSent?: boolean
  readonly [hostRequestContext]?: Readonly<HostRequestContext>
}

export function getLocalRunbookHostErrorContext(error: unknown): Readonly<HostRequestContext> | undefined {
  return error instanceof Error ? (error as HostConnectionError)[hostRequestContext] : undefined
}

type HostMetadata = {
  version: number
  endpoint: string
  token: string
}

export type LocalRunbookExecutionHostRuntime = Omit<RunbookCliRuntime, 'destroy'>

export type LocalRunbookExecutionHostOptions = {
  userDataPath: string
} & (
  | { runtime: LocalRunbookExecutionHostRuntime; createRuntime?: never }
  | { runtime?: never; createRuntime(): Promise<LocalRunbookExecutionHostRuntime> }
)

export type LocalRunbookExecutionClientOptions = {
  userDataPath?: string
  createHeadlessRuntime(): Promise<RunbookCliRuntime>
}

export class LocalRunbookExecutionHostVersionError extends Error {}
export class LocalRunbookExecutionHostAlreadyRunningError extends Error {}

function metadataPath(userDataPath: string): string {
  return path.join(userDataPath, METADATA_FILE_NAME)
}

function ownershipLockPath(userDataPath: string): string {
  return path.join(userDataPath, OWNERSHIP_LOCK_FILE_NAME)
}

function endpointForUserDataPath(userDataPath: string): string {
  const digest = createHash('sha256').update(path.resolve(userDataPath)).digest('hex').slice(0, 24)
  if (process.platform === 'win32') {
    return `\\\\.\\pipe\\bitsentry-ce-runbooks-${digest}`
  }

  // A digest keeps the Unix-domain socket comfortably below platform path limits
  // even when an Electron user-data directory is deeply nested.
  return path.join(os.tmpdir(), `bitsentry-ce-runbooks-${digest}.sock`)
}

function createToken(): string {
  return randomBytes(32).toString('base64url')
}

function isHostMethod(value: unknown): value is HostMethod {
  return value === 'ping' ||
    value === 'listRunbooks' ||
    value === 'deleteRunbook' ||
    value === 'exportRunbooks' ||
    value === 'exportRunbooksToFile' ||
    value === 'importRunbooksFromFile' ||
    value === 'executeRunbook' ||
    value === 'getExecution' ||
    value === 'cancelExecution' ||
    value === 'waitForExecution'
}

function parseRequest(raw: string): HostRequest | null {
  try {
    const value: unknown = JSON.parse(raw)
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
    const request = value as Partial<HostRequest>
    if (
      typeof request.version !== 'number' ||
      typeof request.token !== 'string' ||
      typeof request.id !== 'string' ||
      !isHostMethod(request.method) ||
      !Array.isArray(request.args)
    ) {
      return null
    }
    return request as HostRequest
  } catch {
    return null
  }
}

function parseMetadata(raw: string): HostMetadata | null {
  try {
    const value: unknown = JSON.parse(raw)
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
    const metadata = value as Partial<HostMetadata>
    if (
      typeof metadata.version !== 'number' ||
      typeof metadata.endpoint !== 'string' ||
      typeof metadata.token !== 'string'
    ) {
      return null
    }
    return metadata as HostMetadata
  } catch {
    return null
  }
}

function tokensMatch(actual: string, expected: string): boolean {
  const actualBuffer = Buffer.from(actual)
  const expectedBuffer = Buffer.from(expected)
  return actualBuffer.length === expectedBuffer.length && timingSafeEqual(actualBuffer, expectedBuffer)
}

function writeResponse(socket: net.Socket, response: HostResponse): void {
  socket.end(`${JSON.stringify(response)}\n`)
}

async function endpointIsListening(endpoint: string): Promise<boolean> {
  return await new Promise((resolve) => {
    const socket = net.createConnection(endpoint)
    const finish = (listening: boolean): void => {
      socket.removeAllListeners()
      socket.destroy()
      resolve(listening)
    }
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
    socket.setTimeout(CONNECTION_TIMEOUT_MS, () => finish(false))
  })
}

async function removeStaleUnixSocket(endpoint: string): Promise<void> {
  if (process.platform === 'win32') return
  if (await endpointIsListening(endpoint)) {
    throw new LocalRunbookExecutionHostAlreadyRunningError(
      'A local runbook execution host is already listening for this user data directory.',
    )
  }
  await rm(endpoint, { force: true })
}

async function readMetadata(userDataPath: string): Promise<HostMetadata | null> {
  try {
    const metadata = parseMetadata(await readFile(metadataPath(userDataPath), 'utf-8'))
    return metadata
  } catch {
    return null
  }
}

async function writeMetadata(userDataPath: string, metadata: HostMetadata): Promise<void> {
  await mkdir(userDataPath, { recursive: true, mode: 0o700 })
  const target = metadataPath(userDataPath)
  await writeFile(target, JSON.stringify(metadata), { encoding: 'utf-8', mode: 0o600 })
  await chmod(target, 0o600)
}

async function removeMetadataIfOwned(userDataPath: string, token: string): Promise<void> {
  const metadata = await readMetadata(userDataPath)
  if (metadata !== null && tokensMatch(metadata.token, token)) {
    await rm(metadataPath(userDataPath), { force: true })
  }
}

function isMissingProcess(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error &&
    (error as NodeJS.ErrnoException).code === 'ESRCH'
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return !isMissingProcess(error)
  }
}

type OwnershipLock = {
  pid: number
  token: string | null
  startedAt: number | null
}

function parseOwnershipLock(raw: string): OwnershipLock | null {
  try {
    const value: unknown = JSON.parse(raw)
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
    const { pid, token, startedAt } = value as { pid?: unknown; token?: unknown; startedAt?: unknown }
    if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return null
    return {
      pid,
      token: typeof token === 'string' ? token : null,
      startedAt: typeof startedAt === 'number' && Number.isFinite(startedAt) ? startedAt : null,
    }
  } catch {
    return null
  }
}

function ownershipLockSiblingPath(lockPath: string, purpose: 'publish' | 'reclaim' | 'release'): string {
  return `${lockPath}.${process.pid}.${randomBytes(12).toString('hex')}.${purpose}`
}

function isOwnershipLockLive(lock: OwnershipLock): boolean {
  return isProcessAlive(lock.pid) &&
    (lock.startedAt === null || Date.now() - lock.startedAt < HOST_STARTUP_STALE_MS)
}

function isAlreadyExists(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error &&
    (error as NodeJS.ErrnoException).code === 'EEXIST'
}

function isMissingFile(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error &&
    (error as NodeJS.ErrnoException).code === 'ENOENT'
}

async function publishOwnershipLock(lockPath: string, token: string): Promise<void> {
  const scratchPath = ownershipLockSiblingPath(lockPath, 'publish')
  try {
    const handle = await open(scratchPath, 'wx', 0o600)
    try {
      await handle.writeFile(JSON.stringify({ pid: process.pid, token, startedAt: Date.now() }), 'utf-8')
    } finally {
      await handle.close()
    }
    await link(scratchPath, lockPath)
  } finally {
    await rm(scratchPath, { force: true })
  }
}

async function restoreOwnershipLock(quarantinePath: string, lockPath: string): Promise<void> {
  try {
    await link(quarantinePath, lockPath)
  } catch (error) {
    // A contender may have published its own lock while this one was
    // quarantined. That lock must be left untouched.
    if (!isAlreadyExists(error)) throw error
  }
  await rm(quarantinePath, { force: true })
}

async function waitBeforeOwnershipLockRetry(attempt: number): Promise<void> {
  if (attempt === OWNERSHIP_LOCK_ACQUISITION_ATTEMPTS - 1) return
  const jitterMs = randomBytes(1)[0] % OWNERSHIP_LOCK_RETRY_DELAY_MS
  await new Promise((resolve) => setTimeout(resolve, OWNERSHIP_LOCK_RETRY_DELAY_MS + jitterMs))
}

type OwnershipLockContention = 'retry' | 'already-running' | 'reclaimed'

const LOCAL_HOST_ALREADY_RUNNING_MESSAGE =
  'A local runbook execution host is already starting or listening for this user data directory.'

async function resolveOwnershipLockContention(lockPath: string): Promise<OwnershipLockContention> {
  const rawLock = await readFile(lockPath, 'utf-8').catch(() => null)
  if (rawLock === null) return 'retry'

  const current = parseOwnershipLock(rawLock)
  if (current !== null && isOwnershipLockLive(current)) return 'already-running'

  const quarantinePath = ownershipLockSiblingPath(lockPath, 'reclaim')
  try {
    await rename(lockPath, quarantinePath)
  } catch (error) {
    if (isMissingFile(error)) return 'retry'
    throw error
  }

  const quarantinedLock = await readFile(quarantinePath, 'utf-8').catch(() => null)
  const quarantinedOwner = quarantinedLock === null ? null : parseOwnershipLock(quarantinedLock)
  if (quarantinedOwner !== null && isOwnershipLockLive(quarantinedOwner)) {
    await restoreOwnershipLock(quarantinePath, lockPath)
    return 'already-running'
  }

  await rm(quarantinePath, { force: true })
  return 'reclaimed'
}

async function acquireOwnershipLock(userDataPath: string, token: string): Promise<string> {
  const lockPath = ownershipLockPath(userDataPath)
  await mkdir(userDataPath, { recursive: true, mode: 0o700 })

  for (let attempt = 0; attempt < OWNERSHIP_LOCK_ACQUISITION_ATTEMPTS; attempt += 1) {
    try {
      await publishOwnershipLock(lockPath, token)
      return lockPath
    } catch (error) {
      if (!isAlreadyExists(error)) throw error

      const contention = await resolveOwnershipLockContention(lockPath)
      if (contention === 'already-running') {
        throw new LocalRunbookExecutionHostAlreadyRunningError(
          LOCAL_HOST_ALREADY_RUNNING_MESSAGE,
        )
      }
      if (contention === 'retry') {
        await waitBeforeOwnershipLockRetry(attempt)
        continue
      }
      await waitBeforeOwnershipLockRetry(attempt)
    }
  }

  throw new LocalRunbookExecutionHostAlreadyRunningError(
    'A local runbook execution host is already starting or listening for this user data directory.',
  )
}

async function removeOwnershipLock(lockPath: string | null, token: string): Promise<void> {
  if (lockPath === null) return
  const quarantinePath = ownershipLockSiblingPath(lockPath, 'release')
  try {
    await rename(lockPath, quarantinePath)
  } catch (error) {
    if (isMissingFile(error)) return
    throw error
  }

  try {
    const lock = parseOwnershipLock(await readFile(quarantinePath, 'utf-8'))
    if (lock !== null && lock.token !== null && tokensMatch(lock.token, token)) {
      await rm(quarantinePath, { force: true })
      return
    }
    await restoreOwnershipLock(quarantinePath, lockPath)
  } catch (error) {
    try {
      await restoreOwnershipLock(quarantinePath, lockPath)
    } catch {
      // Preserve the quarantined file rather than risk deleting another host's lock.
    }
    throw error
  }
}

function toErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message !== '') return error.message
  return 'Local runbook execution host request failed.'
}

type HostMethodResultName = Exclude<keyof RunbookCliRuntime, 'destroy' | 'cancelExecution'>
type HostMethodResult = Awaited<ReturnType<RunbookCliRuntime[HostMethodResultName]>> | null | undefined

export class LocalRunbookExecutionHost {
  private readonly endpoint: string
  private readonly token = createToken()
  private server: net.Server | null = null
  private ownershipLock: string | null = null
  private runtime: LocalRunbookExecutionHostRuntime | null
  private runtimePromise: Promise<LocalRunbookExecutionHostRuntime> | null = null
  private readonly activeExecutionStarts = new Set<Promise<void>>()
  private readonly activeExecutionWaits = new Set<Promise<void>>()
  private lastExecutionActivityAt: number | null = null
  private executionStartQueue: Promise<void> = Promise.resolve()

  constructor(private readonly options: LocalRunbookExecutionHostOptions) {
    this.endpoint = endpointForUserDataPath(options.userDataPath)
    this.runtime = options.runtime ?? null
  }

  async start(): Promise<void> {
    if (this.server !== null) return
    this.ownershipLock = await acquireOwnershipLock(this.options.userDataPath, this.token)
    try {
      await removeStaleUnixSocket(this.endpoint)
    } catch (error) {
      await removeOwnershipLock(this.ownershipLock, this.token)
      this.ownershipLock = null
      throw error
    }

    const server = net.createServer((socket) => this.handleConnection(socket))
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(this.endpoint, () => {
          server.removeListener('error', reject)
          resolve()
        })
      })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') {
        await removeOwnershipLock(this.ownershipLock, this.token)
        this.ownershipLock = null
        throw new LocalRunbookExecutionHostAlreadyRunningError(
          'A local runbook execution host is already listening for this user data directory.',
        )
      }
      await removeOwnershipLock(this.ownershipLock, this.token)
      this.ownershipLock = null
      throw error
    }

    try {
      await writeMetadata(this.options.userDataPath, {
        version: LOCAL_RUNBOOK_EXECUTION_HOST_VERSION,
        endpoint: this.endpoint,
        token: this.token,
      })
      this.server = server
    } catch (error) {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      if (process.platform !== 'win32') await rm(this.endpoint, { force: true })
      await removeOwnershipLock(this.ownershipLock, this.token)
      this.ownershipLock = null
      throw error
    }
  }

  async close(): Promise<void> {
    await this.stopAcceptingConnections()
    await this.removeHostFiles()
  }

  private async stopAcceptingConnections(): Promise<void> {
    const server = this.server
    this.server = null
    if (server === null) return
    await new Promise<void>((resolve, reject) => server.close((error) => error === undefined ? resolve() : reject(error)))
  }

  private async removeHostFiles(): Promise<void> {
    // A contender which lost the ownership race has no authority to remove
    // another host's endpoint, metadata, or lock.
    if (this.ownershipLock === null) return
    if (process.platform !== 'win32') await rm(this.endpoint, { force: true })
    await removeMetadataIfOwned(this.options.userDataPath, this.token)
    await removeOwnershipLock(this.ownershipLock, this.token)
    this.ownershipLock = null
  }

  async waitForActiveExecutions(): Promise<void> {
    for (;;) {
      const activeWork = [
        ...this.activeExecutionStarts,
        ...this.activeExecutionWaits,
      ]
      if (activeWork.length > 0) {
        await Promise.all(activeWork)
        continue
      }

      if (this.lastExecutionActivityAt === null) return

      // Detached workers are spawned independently. Keep the shared host
      // available for a short quiet period so a worker which lost the initial
      // ownership race can attach after the first execution completes.
      const quietForMs = Date.now() - this.lastExecutionActivityAt
      if (quietForMs >= EXECUTION_HANDOFF_GRACE_MS) return
      await new Promise((resolve) => setTimeout(resolve, EXECUTION_HANDOFF_GRACE_MS - quietForMs))
    }
  }

  private handleConnection(socket: net.Socket): void {
    let buffer = ''
    socket.setEncoding('utf-8')
    socket.on('data', (chunk: string) => {
      buffer += chunk
      if (Buffer.byteLength(buffer) > MAX_PROTOCOL_LINE_BYTES) {
        writeResponse(socket, { id: '', error: 'Runbook host request is too large.' })
        return
      }
      const newline = buffer.indexOf('\n')
      if (newline < 0) return
      const request = parseRequest(buffer.slice(0, newline))
      if (request === null) {
        writeResponse(socket, { id: '', error: 'Invalid local runbook host request.' })
        return
      }
      void this.handleRequest(socket, request)
    })
  }

  private async handleRequest(socket: net.Socket, request: HostRequest): Promise<void> {
    if (request.version !== LOCAL_RUNBOOK_EXECUTION_HOST_VERSION) {
      writeResponse(socket, { id: request.id, error: 'Local runbook host protocol version mismatch.' })
      return
    }
    if (!tokensMatch(request.token, this.token)) {
      writeResponse(socket, { id: request.id, error: 'Local runbook host capability token was rejected.' })
      return
    }

    try {
      writeResponse(socket, { id: request.id, result: await this.invoke(request.method, request.args) })
    } catch (error) {
      writeResponse(socket, { id: request.id, error: toErrorMessage(error) })
    }
  }

  private async invoke(method: HostMethod, args: unknown[]): Promise<HostMethodResult> {
    if (method === 'ping') return null
    const runtime = await this.getRuntime()
    switch (method) {
      case 'listRunbooks': return runtime.listRunbooks()
      case 'deleteRunbook': return runtime.deleteRunbook(String(args[0] ?? ''))
      case 'exportRunbooks': return runtime.exportRunbooks(args[0] as string[], Boolean(args[1]))
      case 'exportRunbooksToFile': return runtime.exportRunbooksToFile(String(args[0] ?? ''), args[1] as string[], Boolean(args[2]))
      case 'importRunbooksFromFile': return runtime.importRunbooksFromFile(
        String(args[0] ?? ''),
        args[1] as Parameters<RunbookCliRuntime['importRunbooksFromFile']>[1],
      )
      case 'executeRunbook': {
        // SQLite-backed runtimes start an execution inside a transaction. The
        // individual executions can run in parallel, but their transaction
        // setup must not overlap when several CLI processes arrive together.
        return await this.trackExecutionStart(async () => {
          const execution = await this.queueExecutionStart(async () => await runtime.executeRunbook(
            args[0] as Parameters<RunbookCliRuntime['executeRunbook']>[0],
          ))
          this.trackExecution(runtime, execution.executionId)
          return execution
        })
      }
      case 'getExecution': return runtime.getExecution(String(args[0] ?? ''))
      case 'cancelExecution': {
        await runtime.cancelExecution(String(args[0] ?? ''))
        return undefined
      }
      case 'waitForExecution': {
        const options = args[1]
        let waitOptions: Parameters<RunbookCliRuntime['waitForExecution']>[1]
        if (options !== null) {
          waitOptions = options as Parameters<RunbookCliRuntime['waitForExecution']>[1]
        }
        return runtime.waitForExecution(String(args[0] ?? ''), waitOptions)
      }
    }
  }

  private async getRuntime(): Promise<LocalRunbookExecutionHostRuntime> {
    if (this.runtime !== null) return this.runtime
    if (this.options.createRuntime === undefined) throw new Error('Local runbook execution host has no runtime.')
    this.runtimePromise ??= this.options.createRuntime()
    this.runtime = await this.runtimePromise
    return this.runtime
  }

  private trackExecution(
    runtime: LocalRunbookExecutionHostRuntime,
    executionId: string,
  ): void {
    this.lastExecutionActivityAt = Date.now()
    const completion = runtime.waitForExecution(executionId)
      .then(() => {}, () => {})
      .finally(() => {
        this.activeExecutionWaits.delete(completion)
        this.lastExecutionActivityAt = Date.now()
      })
    this.activeExecutionWaits.add(completion)
  }

  private async trackExecutionStart<T>(start: () => Promise<T>): Promise<T> {
    this.lastExecutionActivityAt = Date.now()
    const operation = start()
    const tracked: Promise<void> = operation
      .then(() => {}, () => {})
      .finally(() => {
        this.activeExecutionStarts.delete(tracked)
        this.lastExecutionActivityAt = Date.now()
      })
    this.activeExecutionStarts.add(tracked)
    return await operation
  }

  private async queueExecutionStart<T>(start: () => Promise<T>): Promise<T> {
    const previous = this.executionStartQueue
    let release: (() => void) | undefined
    this.executionStartQueue = new Promise<void>((resolve) => {
      release = resolve
    })
    await previous
    try {
      return await start()
    } finally {
      release?.()
    }
  }
}

async function requestHost<T>(
  metadata: HostMetadata,
  method: HostMethod,
  args: unknown[],
): Promise<T> {
  const id = randomBytes(12).toString('hex')
  return await new Promise<T>((resolve, reject) => {
    const socket = net.createConnection(metadata.endpoint)
    let buffer = ''
    let requestWasSent = false
    let settled = false
    let phase: HostRequestContext['phase'] = 'connect'
    const fail = (error: unknown): void => {
      if (settled) return
      settled = true
      socket.destroy()
      const failure = error instanceof Error ? error : new Error(String(error))
      const code: unknown = Object.getOwnPropertyDescriptor(failure, 'code')?.value
      const syscall: unknown = Object.getOwnPropertyDescriptor(failure, 'syscall')?.value
      const context: Readonly<HostRequestContext> = Object.freeze({
        requestId: id, method, phase, pid: process.pid, requestWasSent,
        ...(typeof code === 'string' && Object.hasOwn(os.constants.errno, code) ? { errno: code } : {}),
        ...(syscall === 'connect' || syscall === 'write' || syscall === 'read' ? { syscall } : {}),
      })
      Object.assign(failure, { requestWasSent, [hostRequestContext]: context })
      reject(failure)
    }
    socket.setEncoding('utf-8')
    socket.setTimeout(CONNECTION_TIMEOUT_MS, () => fail(new Error('Timed out connecting to the local runbook host.')))
    socket.once('error', fail)
    socket.once('close', () => {
      fail(Object.assign(
        new Error('Local runbook host closed the connection before responding.'),
        { code: 'ECONNRESET' },
      ))
    })
    socket.on('data', (chunk: string) => {
      buffer += chunk
      if (Buffer.byteLength(buffer) > MAX_PROTOCOL_LINE_BYTES) {
        fail(new Error('Local runbook host response is too large.'))
        return
      }
      const newline = buffer.indexOf('\n')
      if (newline < 0) return
      try {
        const response = JSON.parse(buffer.slice(0, newline)) as HostResponse
        if (response.id !== id) throw new Error('Local runbook host response id mismatch.')
        if (response.error !== undefined) {
          phase = 'remote-response'
          throw new Error(response.error)
        }
        settled = true
        socket.end()
        resolve(response.result as T)
      } catch (error) {
        fail(error)
      }
    })
    socket.once('connect', () => {
      // Only bound the handshake. A cold local runtime can legitimately take
      // longer than five seconds to initialise its first request.
      socket.setTimeout(0)
      phase = 'write'
      requestWasSent = true
      socket.write(`${JSON.stringify({
        version: LOCAL_RUNBOOK_EXECUTION_HOST_VERSION,
        token: metadata.token,
        id,
        method,
        args,
      } satisfies HostRequest)}\n`, (error) => {
        if (error == null && !settled && phase === 'write') phase = 'wait-response'
      })
    })
  })
}

function isUnavailableConnectionError(error: unknown): boolean {
  return error instanceof Error && (
    'code' in error && (
      (error as NodeJS.ErrnoException).code === 'ECONNREFUSED' ||
      (error as NodeJS.ErrnoException).code === 'ENOENT' ||
      (error as NodeJS.ErrnoException).code === 'EPIPE' ||
      (error as NodeJS.ErrnoException).code === 'ECONNRESET'
    )
  )
}

function requestWasNotSent(error: unknown): boolean {
  return error instanceof Error && (error as HostConnectionError).requestWasSent === false
}

class LocalRunbookExecutionHostClient implements RunbookCliRuntime {
  constructor(
    private readonly metadata: HostMetadata,
    private readonly onDestroy: () => Promise<void>,
  ) {}

  async destroy(): Promise<void> { await this.onDestroy() }
  async listRunbooks() {
    return await requestHost<Awaited<ReturnType<RunbookCliRuntime['listRunbooks']>>>(
      this.metadata,
      'listRunbooks',
      [],
    )
  }
  async deleteRunbook(runbookId: string) {
    return await requestHost<Awaited<ReturnType<RunbookCliRuntime['deleteRunbook']>>>(
      this.metadata,
      'deleteRunbook',
      [runbookId],
    )
  }
  async exportRunbooks(runbookIds: string[], includeGlobals?: boolean) {
    return await requestHost<Awaited<ReturnType<RunbookCliRuntime['exportRunbooks']>>>(
      this.metadata,
      'exportRunbooks',
      [runbookIds, includeGlobals],
    )
  }
  async exportRunbooksToFile(filePath: string, runbookIds: string[], includeGlobals?: boolean) {
    return await requestHost<Awaited<ReturnType<RunbookCliRuntime['exportRunbooksToFile']>>>(
      this.metadata,
      'exportRunbooksToFile',
      [filePath, runbookIds, includeGlobals],
    )
  }
  async importRunbooksFromFile(
    filePath: string,
    options?: Parameters<RunbookCliRuntime['importRunbooksFromFile']>[1],
  ) {
    return await requestHost<Awaited<ReturnType<RunbookCliRuntime['importRunbooksFromFile']>>>(
      this.metadata,
      'importRunbooksFromFile',
      [filePath, options],
    )
  }
  async executeRunbook(input: Parameters<RunbookCliRuntime['executeRunbook']>[0]) {
    return await requestHost<Awaited<ReturnType<RunbookCliRuntime['executeRunbook']>>>(
      this.metadata,
      'executeRunbook',
      [input],
    )
  }
  async getExecution(executionId: string) {
    return await requestHost<Awaited<ReturnType<RunbookCliRuntime['getExecution']>>>(
      this.metadata,
      'getExecution',
      [executionId],
    )
  }
  async cancelExecution(executionId: string) {
    await requestHost<undefined>(this.metadata, 'cancelExecution', [executionId])
  }
  async waitForExecution(executionId: string, options?: Parameters<RunbookCliRuntime['waitForExecution']>[1]) {
    const args: unknown[] = [executionId]
    if (options !== undefined) args.push(options)
    return await requestHost<Awaited<ReturnType<RunbookCliRuntime['waitForExecution']>>>(
      this.metadata,
      'waitForExecution',
      args,
    )
  }
}

/**
 * A CLI invocation first probes a host, then makes its real request. A host
 * owned by another short-lived CLI invocation can disappear in that gap. Keep
 * the recovery at this boundary so every runbook operation gets the same
 * behaviour on Unix sockets and Windows named pipes.
 */
class RetryingLocalRunbookExecutionClient implements RunbookCliRuntime {
  private destroyed = false

  constructor(
    private client: RunbookCliRuntime,
    private readonly acquireClient: () => Promise<RunbookCliRuntime>,
  ) {}

  async destroy(): Promise<void> {
    this.destroyed = true
    await this.client.destroy()
  }

  async listRunbooks() {
    return await this.request((client) => client.listRunbooks(), true)
  }

  async deleteRunbook(runbookId: string) {
    return await this.request((client) => client.deleteRunbook(runbookId))
  }

  async exportRunbooks(runbookIds: string[], includeGlobals?: boolean) {
    return await this.request((client) => client.exportRunbooks(runbookIds, includeGlobals), true)
  }

  async exportRunbooksToFile(filePath: string, runbookIds: string[], includeGlobals?: boolean) {
    return await this.request((client) => client.exportRunbooksToFile(filePath, runbookIds, includeGlobals))
  }

  async importRunbooksFromFile(
    filePath: string,
    options?: Parameters<RunbookCliRuntime['importRunbooksFromFile']>[1],
  ) {
    return await this.request((client) => client.importRunbooksFromFile(filePath, options))
  }

  async executeRunbook(input: Parameters<RunbookCliRuntime['executeRunbook']>[0]) {
    return await this.request((client) => client.executeRunbook(input))
  }

  async getExecution(executionId: string) {
    return await this.request((client) => client.getExecution(executionId), true)
  }

  async cancelExecution(executionId: string) {
    await this.request((client) => client.cancelExecution(executionId))
  }

  async waitForExecution(
    executionId: string,
    options?: Parameters<RunbookCliRuntime['waitForExecution']>[1],
  ) {
    return await this.request((client) => client.waitForExecution(executionId, options), true)
  }

  private async request<T>(
    operation: (client: RunbookCliRuntime) => Promise<T>,
    replayAfterSend = false,
  ): Promise<T> {
    const attemptedClient = this.client
    try {
      return await operation(attemptedClient)
    } catch (error) {
      if (
        !isUnavailableConnectionError(error) ||
        this.destroyed ||
        (!replayAfterSend && !requestWasNotSent(error))
      ) throw error

      // A request which never reached the socket is safe to retry. Requests
      // which may have reached the host are retried only for read operations;
      // replaying a write could run a production command twice.
      if (this.client === attemptedClient) {
        this.client = await this.acquireClient()
      }
      return await operation(this.client)
    }
  }
}

async function connectToDesktopHost(userDataPath: string): Promise<LocalRunbookExecutionHostClient | null> {
  const metadata = await readMetadata(userDataPath)
  if (metadata === null) return null
  if (metadata.version !== LOCAL_RUNBOOK_EXECUTION_HOST_VERSION) {
    throw new LocalRunbookExecutionHostVersionError('The running desktop app uses an incompatible local runbook host protocol.')
  }
  try {
    await requestHost(metadata, 'ping', [])
    return new LocalRunbookExecutionHostClient(metadata, async () => {})
  } catch (error) {
    if (!isUnavailableConnectionError(error)) throw error
    await removeMetadataIfOwned(userDataPath, metadata.token)
    return null
  }
}

async function waitForDesktopHost(userDataPath: string): Promise<LocalRunbookExecutionHostClient | null> {
  const deadline = Date.now() + HOST_HANDOFF_RETRY_WINDOW_MS
  while (Date.now() < deadline) {
    const client = await connectToDesktopHost(userDataPath)
    if (client !== null) return client
    await new Promise((resolve) => setTimeout(resolve, HOST_METADATA_RETRY_DELAY_MS))
  }
  return null
}

async function createLocalRunbookExecutionClientOnce(
  options: LocalRunbookExecutionClientOptions,
): Promise<RunbookCliRuntime> {
  const userDataPath = path.resolve(options.userDataPath ?? getRuntimeUserDataPath())
  const deadline = Date.now() + HOST_ACQUISITION_TIMEOUT_MS
  while (Date.now() < deadline) {
    const desktopClient = await connectToDesktopHost(userDataPath)
    if (desktopClient !== null) return desktopClient

    let headlessRuntime: RunbookCliRuntime | null = null
    const destroyHeadlessRuntime = async (): Promise<void> => {
      const runtime = headlessRuntime
      if (runtime !== null) await runtime.destroy()
    }
    const host = new LocalRunbookExecutionHost({
      userDataPath,
      async createRuntime() {
        headlessRuntime ??= await options.createHeadlessRuntime()
        return headlessRuntime
      },
    })
    try {
      await host.start()
      const metadata = await readMetadata(userDataPath)
      if (metadata === null) throw new Error('Headless runbook host did not publish its capability metadata.')
      return new LocalRunbookExecutionHostClient(metadata, async () => {
        await host.waitForActiveExecutions()
        await host.close()
        await destroyHeadlessRuntime()
      })
    } catch (error) {
      await host.close().catch(() => {})
      await destroyHeadlessRuntime().catch(() => {})
      if (error instanceof LocalRunbookExecutionHostAlreadyRunningError) {
        const desktopClientAfterRace = await waitForDesktopHost(userDataPath)
        if (desktopClientAfterRace !== null) return desktopClientAfterRace
        continue
      }
      throw error
    }
  }

  throw new LocalRunbookExecutionHostAlreadyRunningError(
    'A local runbook execution host did not become available after waiting for its owner to exit.',
  )
}

export async function createLocalRunbookExecutionClient(
  options: LocalRunbookExecutionClientOptions,
): Promise<RunbookCliRuntime> {
  const initialClient = await createLocalRunbookExecutionClientOnce(options)
  return new RetryingLocalRunbookExecutionClient(
    initialClient,
    async () => await createLocalRunbookExecutionClientOnce(options),
  )
}
