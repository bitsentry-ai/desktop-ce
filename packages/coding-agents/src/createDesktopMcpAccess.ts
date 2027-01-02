import { randomInt, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { McpAccessState } from '@bitsentry-ce/components/settings/mcp-access-client'
import type { DesktopConnectorRuntimeService } from '@bitsentry-ce/core/features/connectors'
import { createDesktopStateHandlers } from '@bitsentry-ce/core/features/desktop-state/desktop-state.handlers'
import type { DbClient } from '@bitsentry-ce/core/features/desktop/desktop-database-client'
import { createMcpAccessHandler, createMcpAccessKey, findMcpAccessKey, type McpAccessPort } from '@bitsentry-ce/core/features/mcp-access'
import type { RunbookRecord } from '@bitsentry-ce/core/features/runbooks/desktop-runbook.types'
import { SqliteRunbookResultStore } from '@bitsentry-ce/core/features/runbooks/desktop-runbook-result.store'
import { createKeyedLock } from '@bitsentry-ce/core/shared/create-keyed-lock'
import { asIsoString, asNullableIsoString, asOptionalNonEmptyString, asRecord, asString, safeJsonParse } from '@bitsentry-ce/core/shared/values'
import { localhostHostValidation, toNodeHandler } from '@modelcontextprotocol/node'
import { z } from 'zod'
import type { AgentLlmAdapterService } from './agent-llm-adapter.service.js'
import type { AgentRuntimeSessionController } from './agent.handlers.js'
import { BODY_TOO_LARGE, readBearerToken, readMcpRequestBody, sendJson } from './host-mcp-server.service.js'
import { codingAgentsLogger as log } from './logger.js'

const KEY_ROW = 'mcp.accessKey.'
const PORT_ROW = 'mcp.accessPort'
const LAST_USED_STEP_MS = 60_000
const MAX_MESSAGES = 20
const SAFE_TOOLS = 'auto-accept-edits'

const createKeySchema = z.object({ name: z.string().trim().min(1).max(80) }).strict()
const deleteKeySchema = z.object({ id: z.string().min(1) }).strict()
const storedKeySchema = z.object({ name: z.string(), prefix: z.string(), hash: z.string(), createdAt: z.string(), lastUsedAt: z.string().nullable() })
const chatMessageSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('user'), text: z.string().catch('') }),
  z.object({
    kind: z.literal('agent'),
    finalText: z.string().nullish(),
    errorMsg: z.string().nullish(),
    iterations: z.array(z.object({ text: z.string() })).catch([]),
    toolCalls: z.array(z.object({ output: z.string().nullish() })).catch([]),
  }),
])
type StoredChatMessage = z.infer<typeof chatMessageSchema>

/** What changed in an incident that an outside MCP client started or continued. */
interface McpAccessIncidentChange { id: string; sessionId: string; title?: string; prompt?: string; state?: string; createdAt?: string }

export interface DesktopMcpAccessDependencies {
  db: DbClient
  agentRuntime: Pick<AgentRuntimeSessionController, 'start' | 'send' | 'cancel' | 'restoreQueue' | 'listRunbookAuthoringProposals'>
  llmAdapter: Pick<AgentLlmAdapterService, 'getDefaultSelection'>
  runbookStore: { list(): Promise<RunbookRecord[]>; get(id: string): Promise<RunbookRecord | null> }
  connectorRuntime: Pick<DesktopConnectorRuntimeService, 'getConnectorOperations'>
  windowGetter(): { isDestroyed(): boolean; webContents: { send(channel: string, payload: McpAccessIncidentChange): void } } | null
}

export interface DesktopMcpAccess {
  handlers: {
    'mcpAccess:get'(payload?: unknown): Promise<McpAccessState>
    'mcpAccess:createKey'(payload: unknown): Promise<{ key: string }>
    'mcpAccess:deleteKey'(payload: unknown): Promise<{ deleted: boolean }>
    'mcpAccess:changePort'(payload?: unknown): Promise<McpAccessState>
  }
  /** Listens while a key exists, and stops when there is none. Call it at startup and after a database reset. */
  sync(): Promise<void>
  stop(): Promise<void>
}

function isWaitingForApproval(message: StoredChatMessage | undefined): boolean {
  return message?.kind === 'agent' &&
    message.toolCalls.some(({ output }) => asRecord(safeJsonParse<unknown>(output, null)).status === 'waiting_for_approval')
}

function toAccessMessage(message: StoredChatMessage) {
  if (message.kind === 'user') return { from: message.kind, text: message.text }
  const text = message.finalText ?? message.iterations.at(-1)?.text
  return { from: message.kind, text: [text, message.errorMsg].filter(Boolean).join('\n\n') }
}

function createDesktopMcpAccessPort({ db, agentRuntime, llmAdapter, runbookStore, connectorRuntime, windowGetter }: DesktopMcpAccessDependencies, sentBy: string): McpAccessPort {
  const incidents = createDesktopStateHandlers(db)
  const results = new SqliteRunbookResultStore(db)
  const findIncident = async (id: string) => {
    const row = await db.incidentThread.findUnique({ where: { id } })
    if (row === null || row.deletedAt !== null) return undefined
    return {
      id: asString(row.id),
      title: asString(row.title),
      state: asString(row.state),
      createdAt: asIsoString(row.createdAt),
      archived: row.archivedAt !== null,
    }
  }
  const saveIncident = async (change: McpAccessIncidentChange): Promise<void> => {
    await incidents['incidents:saveThread']({ thread: change })
    const window = windowGetter()
    if (window?.isDestroyed() === false) window.webContents.send('bitsentry:incidents:changed', change)
  }
  const needsApproval = async (incidentThreadId: string): Promise<boolean> => {
    const drafts = await agentRuntime.listRunbookAuthoringProposals({ incidentThreadId })
    if (drafts.some((draft) => draft.isLatest && draft.status === 'pending_approval')) return true
    const operations = await connectorRuntime.getConnectorOperations().list(incidentThreadId)
    return operations.some((operation) => operation.status === 'proposed')
  }

  return {
    listIncidents: async (limit) => (await incidents['incidents:list']())
      .filter((incident) => !incident.archived)
      .slice(0, limit)
      .map(({ id, title, state, createdAt }) => ({ id, title, state, createdAt })),
    getIncident: async (incidentId) => {
      const incident = await findIncident(incidentId)
      if (incident === undefined) return null
      const live = await agentRuntime.restoreQueue(incidentId)
      const saved = live?.snapshot.messages ?? (await incidents['incidents:getThreadMessages']({ threadId: incidentId })).messages
      const messages = saved.slice(-MAX_MESSAGES).flatMap((message) => chatMessageSchema.safeParse(message).data ?? [])
      const { id, title, createdAt } = incident
      // A turn without a session was cut off when the app closed.
      const savedState = incident.state === 'RUNNING' ? 'CANCELLED' : incident.state
      return {
        id, title, createdAt,
        state: live?.snapshot.runtimeState ?? savedState,
        // A run or tool call waits only in a live session. After a restart nobody can approve it.
        needsApproval: (live !== null && isWaitingForApproval(messages.at(-1))) || await needsApproval(incidentId),
        messages: messages.map(toAccessMessage),
      }
    },
    startIncident: async (prompt) => {
      const incidentId = randomUUID()
      const createdAt = new Date().toISOString()
      const llm = await llmAdapter.getDefaultSelection()
      const sessionId = await agentRuntime.start({ prompt, sentBy, llm, incidentThreadId: incidentId, accessLevel: SAFE_TOOLS })
      await saveIncident({ id: incidentId, title: prompt.slice(0, 50), prompt, createdAt, state: 'RUNNING', sessionId })
      return { incidentId }
    },
    sendIncidentMessage: async (incidentId, message) => {
      const incident = await findIncident(incidentId)
      if (incident === undefined) throw new Error('Incident not found.')
      if (incident.archived) throw new Error('This incident is archived. Nothing was sent. Restore it in BitSentry first.')
      const live = await agentRuntime.restoreQueue(incidentId)
      const llm = live === null ? await llmAdapter.getDefaultSelection() : undefined
      const sessionId = await agentRuntime.send({ message, sentBy, llm, incidentThreadId: incidentId, accessLevel: SAFE_TOOLS })
      await saveIncident({ id: incidentId, sessionId })
    },
    stopIncident: async (incidentId) => {
      if (await findIncident(incidentId) === undefined) throw new Error('Incident not found.')
      const live = await agentRuntime.restoreQueue(incidentId)
      if (live?.snapshot.runtimeState !== 'RUNNING') throw new Error('BitSentry is not working on this incident, so nothing was stopped.')
      agentRuntime.cancel(live.sessionId)
    },
    listRunbooks: () => runbookStore.list(),
    getRunbook: (runbookId) => runbookStore.get(runbookId),
    listResults: async (limit, incidentThreadId) => {
      const rows = await db.investigationSession.findMany({
        where: { executionId: { not: null }, ...(incidentThreadId !== undefined && { incidentThreadId }) },
        select: { executionId: true, runbookId: true, runbookTitle: true, incidentThreadId: true, status: true, startedAt: true, completedAt: true },
        orderBy: { startedAt: 'desc' },
        take: limit,
      })
      return rows.map((row) => ({
        executionId: asString(row.executionId),
        runbookId: asString(row.runbookId),
        runbookTitle: asString(row.runbookTitle),
        incidentThreadId: asOptionalNonEmptyString(row.incidentThreadId),
        status: asString(row.status),
        startedAt: asIsoString(row.startedAt),
        completedAt: asNullableIsoString(row.completedAt),
      }))
    },
    getResult: (executionId) => results.getExecutionSnapshotByExecutionId(executionId),
  }
}

/** Lets other apps on this computer use BitSentry over MCP with a key that the user creates in Settings. */
export function createDesktopMcpAccess(dependencies: DesktopMcpAccessDependencies): DesktopMcpAccess {
  const { db } = dependencies
  const lock = createKeyedLock()
  const hasLocalHost = localhostHostValidation()
  let server: Server | undefined

  const readKeys = async () => {
    const rows = await db.setting.findMany({ where: { key: { startsWith: KEY_ROW } }, orderBy: { createdAt: 'asc' } })
    return rows.flatMap((row) => {
      const { data } = storedKeySchema.safeParse(safeJsonParse<unknown>(asString(row.value), null))
      return data === undefined ? [] : [{ id: asString(row.key).slice(KEY_ROW.length), ...data }]
    })
  }
  const readPort = async (): Promise<number | null> =>
    Number((await db.setting.findUnique({ where: { key: PORT_ROW } }))?.value) || null
  const saveNewPort = async (): Promise<number> => {
    const now = new Date().toISOString()
    // Below the ports that systems give to outgoing connections, so that the port is still free after a restart.
    const port = randomInt(20_000, 32_000)
    const row = { key: PORT_ROW, value: String(port), type: 'number', updatedAt: now }
    await db.setting.upsert({ where: { key: PORT_ROW }, update: row, create: { ...row, createdAt: now } })
    return port
  }

  /** The name of the key that the request uses. */
  const readSender = async (request: IncomingMessage): Promise<string | undefined> => {
    const received = readBearerToken(request.headers.authorization)
    const match = received === undefined ? undefined : findMcpAccessKey(received, await readKeys())
    if (match === undefined) return undefined
    const { id, ...stored } = match
    if (Date.now() - Date.parse(stored.lastUsedAt ?? stored.createdAt) > LAST_USED_STEP_MS || stored.lastUsedAt === null) {
      const lastUsedAt = new Date().toISOString()
      await db.setting.updateMany({ where: { key: KEY_ROW + id }, data: { value: JSON.stringify({ ...stored, lastUsedAt }), updatedAt: lastUsedAt } })
    }
    return stored.name
  }
  const handleRequest = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    if (request.headers.origin !== undefined) { sendJson(response, 403, { error: 'Forbidden' }); return }
    if (!hasLocalHost(request, response)) return
    if (request.url?.split('?')[0] !== '/mcp') { sendJson(response, 404, { error: 'Not found' }); return }
    const sentBy = await readSender(request)
    if (sentBy === undefined) {
      sendJson(response, 401, { error: 'Unauthorized' }, { 'cache-control': 'no-store', 'www-authenticate': 'Bearer' })
      return
    }
    if (request.method !== 'POST') { sendJson(response, 405, { error: 'Method not allowed' }, { allow: 'POST', connection: 'close' }); return }
    let body
    try {
      body = await readMcpRequestBody(request)
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Invalid MCP request'
      sendJson(response, message === BODY_TOO_LARGE ? 413 : 400, { jsonrpc: '2.0', error: { code: -32700, message }, id: null }, { connection: 'close' })
      return
    }
    await toNodeHandler(createMcpAccessHandler(createDesktopMcpAccessPort(dependencies, sentBy)))(request, response, body)
  }

  const close = async (): Promise<void> => {
    const closing = server
    server = undefined
    if (closing === undefined) return
    const closed = once(closing, 'close')
    closing.close()
    closing.closeAllConnections()
    await closed
  }
  const listenWhileKeysExist = async (): Promise<void> => {
    if ((await readKeys()).length === 0) { await close(); return }
    if (server !== undefined) return
    const port = await readPort() ?? await saveNewPort()
    const next = createServer((request, response) => {
      handleRequest(request, response).catch((error: unknown) => {
        log.warn('[mcp-access] request failed', error)
        sendJson(response, 500, { error: 'Internal server error' })
      })
    })
    next.on('error', (error) => { log.warn('[mcp-access] server error', { port }, error) })
    try {
      next.listen(port, '127.0.0.1')
      await once(next, 'listening')
      server = next
    } catch {
      // The listener above logs the reason, and the Settings page shows that the port is taken.
    }
  }
  const sync = () => lock('server', listenWhileKeysExist)
  const stop = () => lock('server', close)
  const getState = async (): Promise<McpAccessState> => {
    await sync()
    const [port, keys] = await Promise.all([readPort(), readKeys()])
    return {
      url: port === null ? null : `http://127.0.0.1:${String(port)}/mcp`,
      isPortTaken: keys.length > 0 && server === undefined,
      keys: keys.map(({ id, name, prefix, createdAt, lastUsedAt }) => ({ id, name, prefix, createdAt, lastUsedAt })),
    }
  }

  return {
    handlers: {
      'mcpAccess:get': getState,
      'mcpAccess:createKey': async (payload) => {
        const { name } = createKeySchema.parse(payload)
        const { key, hash, prefix } = createMcpAccessKey()
        const now = new Date().toISOString()
        const value = JSON.stringify({ name, prefix, hash, createdAt: now, lastUsedAt: null })
        await db.setting.create({ data: { key: KEY_ROW + randomUUID(), value, type: 'json', createdAt: now, updatedAt: now } })
        await sync()
        return { key }
      },
      'mcpAccess:deleteKey': async (payload) => {
        const { count } = await db.setting.deleteMany({ where: { key: KEY_ROW + deleteKeySchema.parse(payload).id } })
        await sync()
        return { deleted: count > 0 }
      },
      'mcpAccess:changePort': async () => {
        await lock('server', async () => {
          await close()
          await saveNewPort()
          await listenWhileKeysExist()
        })
        return getState()
      },
    },
    sync,
    stop,
  }
}
