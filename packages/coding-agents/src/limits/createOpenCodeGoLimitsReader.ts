import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import type { AgentLimitWindow } from '@bitsentry-ce/core/features/agent-usage'
import { openCodeDataDirectory, type OpenCodeSqliteQuery } from '../usage/opencode-usage-reader.js'
import { withPrivateSqliteCopy } from '../usage/with-private-sqlite-copy.js'
import { unavailableLimits, type ProviderLimitsReader, type ProviderLimitsResult } from './agent-limits.service.js'

const OPENCODE_GO_USAGE_URL = 'https://opencode.ai/zen/go/v1/usage'
const OPENCODE_GO_HOST = 'opencode.ai'
const OPENCODE_CONSOLE_SERVER = 'https://opencode.ai/console'
const MAX_REPLY_BYTES = 64 * 1024
const CREDENTIAL_INTEGRATIONS = ['opencode', 'opencode-go'] as const

class UnknownCredentialStore extends Error {
  constructor() {
    super("OpenCode's credential store is in a shape this app does not know.")
    this.name = 'UnknownCredentialStore'
  }
}

const tableRowSchema = z.object({ name: z.string() })
const credentialRowSchema = z.object({ integration_id: z.string(), value: z.unknown() })
const storedCredentialSchema = z.object({
  type: z.string(),
  key: z.string().optional(),
  metadata: z.object({ server: z.unknown().optional() }).nullish(),
})
const authFileEntrySchema = z.object({ type: z.string(), key: z.string().optional() })
const usageMeterSchema = z.object({ percent: z.number().refine(Number.isFinite), resetsAt: z.iso.datetime({ offset: true }) })
const usageReplySchema = z.object({
  usage: z.object({ rolling: usageMeterSchema, weekly: usageMeterSchema, monthly: usageMeterSchema }),
})
type UsageReply = z.infer<typeof usageReplySchema>

/** Fetches a URL the way the global `fetch` does. Tests pass a fake. */
export type LimitsFetch = (url: string, init: RequestInit) => Promise<Response>

export interface OpenCodeGoLimitsReaderOptions {
  env: NodeJS.ProcessEnv
  homeDir: string
  query: OpenCodeSqliteQuery
  fetch?: LimitsFetch
  /** Reads a text file, or resolves undefined when it does not exist. */
  readTextFile?: (filePath: string) => Promise<string | undefined>
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}

async function readTextFileIfPresent(filePath: string): Promise<string | undefined> {
  try {
    return await readFile(filePath, 'utf8')
  } catch (error) {
    if (isMissing(error)) return undefined
    throw error
  }
}

const authFileSchema = z.record(z.string(), z.unknown())

function parseStored<T>(text: string, schema: z.ZodType<T>): T {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    throw new UnknownCredentialStore()
  }
  const parsed = schema.safeParse(value)
  if (!parsed.success) throw new UnknownCredentialStore()
  return parsed.data
}

function withoutTrailingSlashes(pathname: string): string {
  let end = pathname.length
  while (end > 0 && pathname[end - 1] === '/') end -= 1
  return pathname.slice(0, end)
}

function isConsoleServer(server: unknown): boolean {
  if (server === undefined || server === null) return true
  if (typeof server !== 'string') return false
  try {
    const url = new URL(server)
    return `${url.origin}${withoutTrailingSlashes(url.pathname)}` === OPENCODE_CONSOLE_SERVER
  } catch {
    return false
  }
}

function keyFromStoredCredential(value: unknown): string | undefined {
  if (typeof value !== 'string') throw new UnknownCredentialStore()
  const credential = parseStored(value, storedCredentialSchema)
  if (credential.type !== 'key' || credential.key === undefined) return undefined
  if (!isConsoleServer(credential.metadata?.server)) return undefined
  return credential.key.trim()
}

async function readCredentialKeys(dbPath: string, query: OpenCodeSqliteQuery): Promise<string[]> {
  const tables = await query({ dbPath, sql: "SELECT name FROM sqlite_master WHERE type = 'table'", row: tableRowSchema })
  if (!tables.rows.some((row) => row.name === 'credential')) return []
  const result = await query({
    dbPath,
    sql: `SELECT integration_id, value FROM credential
      WHERE integration_id IN ('opencode', 'opencode-go') AND active IS NOT 0
      ORDER BY active DESC, time_created DESC, id DESC`,
    row: credentialRowSchema,
  })
  if (result.invalidRows > 0) throw new UnknownCredentialStore()
  const keys: string[] = []
  for (const integration of CREDENTIAL_INTEGRATIONS) {
    const row = result.rows.find((candidate) => candidate.integration_id === integration)
    const key = row === undefined ? undefined : keyFromStoredCredential(row.value)
    if (key !== undefined && key !== '') keys.push(key)
  }
  return keys
}

interface StoredKeys {
  keys: string[]
  /** The credential store exists but could not be read, for example while OpenCode held a lock on it. */
  readFailed: boolean
}

async function readStoredKeys(dbPath: string, query: OpenCodeSqliteQuery): Promise<StoredKeys> {
  try {
    return { keys: await withPrivateSqliteCopy(dbPath, (copyPath) => readCredentialKeys(copyPath, query)), readFailed: false }
  } catch (error) {
    if (error instanceof UnknownCredentialStore) throw error
    return { keys: [], readFailed: !isMissing(error) }
  }
}

function keyFromAuthFile(text: string): string | undefined {
  const auth = parseStored(text, authFileSchema)
  if (!('opencode-go' in auth)) return undefined
  const entry = authFileEntrySchema.safeParse(auth['opencode-go'])
  if (!entry.success) throw new UnknownCredentialStore()
  return entry.data.type === 'api' ? entry.data.key?.trim() : undefined
}

async function readOpenCodeGoKeys(options: OpenCodeGoLimitsReaderOptions): Promise<StoredKeys> {
  const { env } = options
  const directory = openCodeDataDirectory(env, options.homeDir)
  const inline = env.OPENCODE_AUTH_CONTENT?.trim()
  const authText = inline !== undefined && inline !== '' ? inline : await (options.readTextFile ?? readTextFileIfPresent)(path.join(directory, 'auth.json'))
  const fileKey = authText === undefined ? undefined : keyFromAuthFile(authText)
  const goKey = fileKey ?? env.OPENCODE_API_KEY?.trim()
  const configuredDatabase = env.OPENCODE_DB?.trim() ?? ''
  const databaseFile = configuredDatabase === '' ? 'opencode.db' : configuredDatabase
  const readDatabase = (inline === undefined || inline === '') && databaseFile !== ':memory:'
  const stored = readDatabase ? await readStoredKeys(path.resolve(directory, databaseFile), options.query) : { keys: [], readFailed: false }
  return {
    keys: [...new Set([...stored.keys, goKey].filter((key): key is string => key !== undefined && key !== ''))],
    readFailed: stored.readFailed,
  }
}

function isOpenCodeGoUrl(url: string): boolean {
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'https:' && parsed.hostname === OPENCODE_GO_HOST && parsed.port === '' && parsed.username === '' && parsed.password === ''
  } catch {
    return false
  }
}

type UsageAnswer = { kind: 'ok'; text: string } | { kind: 'too_large' } | { kind: 'rejected'; status: number } | { kind: 'failed' }

async function discardBody(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => undefined)
}

async function readCappedText(response: Response): Promise<UsageAnswer> {
  if (response.body === null) return { kind: 'ok', text: '' }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
    size += chunk.value.byteLength
    if (size > MAX_REPLY_BYTES) {
      await reader.cancel().catch(() => undefined)
      return { kind: 'too_large' }
    }
    chunks.push(chunk.value)
  }
  return { kind: 'ok', text: Buffer.concat(chunks).toString('utf8') }
}

async function askUsage(fetchUsage: LimitsFetch, key: string, signal: AbortSignal): Promise<UsageAnswer> {
  if (!isOpenCodeGoUrl(OPENCODE_GO_USAGE_URL)) return { kind: 'failed' }
  let response: Response
  try {
    response = await fetchUsage(OPENCODE_GO_USAGE_URL, {
      method: 'GET',
      headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
      redirect: 'manual',
      signal,
    })
  } catch {
    return { kind: 'failed' }
  }
  const fromOpenCodeGo = !response.redirected && (response.url === '' || isOpenCodeGoUrl(response.url))
  if (fromOpenCodeGo && response.status === 200) {
    try {
      return await readCappedText(response)
    } catch {
      return { kind: 'failed' }
    }
  }
  await discardBody(response)
  if (fromOpenCodeGo && (response.status === 401 || response.status === 403)) return { kind: 'rejected', status: response.status }
  return { kind: 'failed' }
}

function parseUsageReply(text: string): UsageReply | undefined {
  try {
    const parsed = usageReplySchema.safeParse(JSON.parse(text))
    return parsed.success ? parsed.data : undefined
  } catch {
    return undefined
  }
}

function clampPercent(value: number): number {
  return Math.min(100, Math.max(0, value))
}

function mapUsageReply(reply: UsageReply): ProviderLimitsResult {
  const window = (id: string, kind: AgentLimitWindow['kind'], windowMinutes: number | null, meter: UsageReply['usage']['rolling']): AgentLimitWindow => ({
    id: `opencode:go_${id}`,
    kind,
    usedPercent: clampPercent(meter.percent),
    resetsAt: new Date(Date.parse(meter.resetsAt)).toISOString(),
    windowMinutes,
  })
  return {
    plan: 'OpenCode Go',
    windows: [
      window('rolling', 'session', 5 * 60, reply.usage.rolling),
      window('weekly', 'weekly', 7 * 24 * 60, reply.usage.weekly),
      window('monthly', 'monthly', null, reply.usage.monthly),
    ],
  }
}

/**
 * OpenCode Go limits, read with the user's own OpenCode API key from
 * OpenCode's credential store, `auth.json` or `OPENCODE_API_KEY`. The key is
 * read when limits are asked for, kept only for that request and sent only to
 * https://opencode.ai, with redirects refused. A key stored for another server
 * is never sent. No key, or no Go plan on it, gives `limits_opencode_go_unavailable`.
 * A credential store or reply in a shape this app does not know means the
 * limits are not supported. A credential store that exists but cannot be read
 * right now, for example while OpenCode holds a lock on it, is a failed read
 * once the other keys did not give the limits.
 */
export function createOpenCodeGoLimitsReader(options: OpenCodeGoLimitsReaderOptions): ProviderLimitsReader {
  return async (signal) => {
    signal.throwIfAborted()
    let found: StoredKeys
    try {
      found = await readOpenCodeGoKeys(options)
    } catch (error) {
      return unavailableLimits(error instanceof UnknownCredentialStore ? 'not_supported' : 'failed')
    }
    signal.throwIfAborted()
    const fetchUsage = options.fetch ?? fetch
    let answer: UsageAnswer = { kind: 'failed' }
    for (const key of found.keys) {
      answer = await askUsage(fetchUsage, key, signal)
      if (answer.kind !== 'rejected') break
    }
    if (answer.kind === 'ok') {
      const reply = parseUsageReply(answer.text)
      return reply === undefined ? unavailableLimits('not_supported') : mapUsageReply(reply)
    }
    if (answer.kind === 'too_large') return unavailableLimits('not_supported')
    if (found.readFailed) return unavailableLimits('failed')
    if (found.keys.length === 0 || (answer.kind === 'rejected' && answer.status === 403)) {
      return unavailableLimits('not_supported', 'limits_opencode_go_unavailable')
    }
    return unavailableLimits('failed')
  }
}
