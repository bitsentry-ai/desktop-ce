import { randomUUID } from 'node:crypto'
import log from 'electron-log'
import type { ExternalMcpServer, ExternalMcpServerRepository, McpServerHealth } from '@bitsentry-ce/coding-agents/mcp'
import type { DbClient, DbRow } from '@bitsentry-ce/core/features/desktop/desktop-database-client'
import { mcpServerRecordSchema, normalizeMcpGrantUrl, parseMcpToolPolicyRule, type McpServerConfig, type McpServerRecord, type McpServerTransportConfig, type McpServerUpdate, type McpServerVariable } from '@bitsentry-ce/core/features/mcp'
import { createKeyedLock } from '@bitsentry-ce/core/shared/create-keyed-lock'
import { isSecretVariable, planServerSecrets, type LocalMcpCredentialsStore, type McpServerSecrets } from './mcp-credentials-store.js'

const CORRUPT_MSG = 'Stored MCP server configuration is corrupt or unsupported.'
const NO_SECRETS: McpServerSecrets = { variables: {} }

function iso(value: DbRow[string]): DbRow[string] { return value instanceof Date ? value.toISOString() : (value ?? null) }
function mapVariables(transport: McpServerTransportConfig, map: (variable: McpServerVariable) => McpServerVariable): McpServerTransportConfig {
  return transport.type === 'stdio' ? { ...transport, env: transport.env.map(map) } : { ...transport, headers: transport.headers.map(map) }
}
function hydrate(row: DbRow): McpServerRecord {
  const { id, name, timeoutMs, revision, lastToolCount } = row
  const enabled = Boolean(row.enabled)
  let transport: unknown
  try { transport = JSON.parse(String(row.configJson)) } catch (error) { throw new Error(CORRUPT_MSG, { cause: error }) }
  const { data } = mcpServerRecordSchema.safeParse({
    id, name, enabled, transport, timeoutMs, revision, lastToolCount,
    eager: Boolean(row.eager), toolPolicy: parseMcpToolPolicyRule(String(row.toolPolicyJson)), trustReadOnlyHints: Boolean(row.trustReadOnlyHints),
    lastStatus: enabled ? (row.lastStatus ?? 'idle') : 'disabled', lastError: row.lastError ?? null,
    lastSyncedAt: iso(row.lastSyncedAt), createdAt: iso(row.createdAt), updatedAt: iso(row.updatedAt),
  })
  if (!data) throw new Error(CORRUPT_MSG)
  return { ...data, transport: mapVariables(data.transport, (v) => (isSecretVariable(v) ? { ...v, value: '', sensitive: true } : v)) }
}
function assertUrls(transport: McpServerTransportConfig): void {
  if (transport.type === 'stdio') return
  const { issuer, authorizationEndpoint, tokenEndpoint } = transport.oauth ?? {}
  for (const url of [transport.url, issuer, authorizationEndpoint, tokenEndpoint]) if (url) normalizeMcpGrantUrl(url)
}
/** The transport as SQLite keeps it: each secret value is replaced by a note of whether the keychain holds one. */
function redact(server: string, transport: McpServerTransportConfig, secrets: McpServerSecrets): McpServerTransportConfig {
  const redacted = mapVariables(transport, (variable) => {
    const { name, value } = variable
    if (!isSecretVariable(variable)) return { name, value, sensitive: false }
    const isStored = Object.hasOwn(secrets.variables, name)
    return { name, value: '', sensitive: true, valueRedacted: isStored, ...(isStored ? { storedAs: { server, variable: name } } : {}) }
  })
  if (redacted.type === 'stdio' || !redacted.oauth) return redacted
  const clientSecret = secrets.oauthClientSecret === undefined ? undefined : { value: '', sensitive: true, valueRedacted: true, storedAs: { server } }
  return { ...redacted, oauth: { ...redacted.oauth, clientSecret } }
}
/** The transport with its secret values filled in; a value the keychain does not hold stays empty. */
function reveal(transport: McpServerTransportConfig, secrets: McpServerSecrets): McpServerTransportConfig {
  const revealed = mapVariables(transport, (v) => (v.sensitive && Object.hasOwn(secrets.variables, v.name) ? { ...v, value: secrets.variables[v.name] } : v))
  if (revealed.type === 'stdio' || !revealed.oauth?.clientSecret) return revealed
  const { oauth } = revealed
  return { ...revealed, oauth: { ...oauth, clientSecret: { value: secrets.oauthClientSecret ?? '', sensitive: true } } }
}
/** Persists redacted MCP server configs in SQLite and hydrates secrets from the OS-keychain store. */
export class SqliteMcpServerRepository implements ExternalMcpServerRepository {
  /** Keychain and SQLite writes of one server must not interleave. */
  private readonly inOrder = createKeyedLock()
  constructor(private readonly db: DbClient, private readonly credentialsStore: LocalMcpCredentialsStore) {}
  async hasEnabled(): Promise<boolean> {
    const rows = await this.db.$queryRaw<DbRow>('SELECT 1 AS "present" FROM "McpServer" WHERE "enabled" = 1 LIMIT 1')
    return rows.length > 0
  }
  async list(): Promise<McpServerRecord[]> { return (await this.db.mcpServer.findMany({ orderBy: { name: 'asc' } })).map(hydrate) }
  async getById(id: string): Promise<McpServerRecord | null> { const row = await this.db.mcpServer.findUnique({ where: { id } }); return row ? hydrate(row) : null }
  async getByName(name: string): Promise<McpServerRecord | null> { const row = await this.db.mcpServer.findUnique({ where: { name: name.trim() } }); return row ? hydrate(row) : null }
  async getMaterialized(id: string): Promise<ExternalMcpServer | null> { const record = await this.getById(id); return record && this.materialize(record) }
  async listMaterialized(records: readonly McpServerRecord[]): Promise<ExternalMcpServer[]> {
    const secretsById = await this.credentialsStore.getManyServerSecrets(records.map((r) => r.id))
    return records.map((record) => ({ record, transport: reveal(record.transport, secretsById.get(record.id) ?? NO_SECRETS) }))
  }
  create(input: McpServerConfig): Promise<McpServerRecord> {
    const id = randomUUID()
    return this.inOrder(id, async () => {
      const { name, transport, enabled, eager, trustReadOnlyHints, timeoutMs } = input
      assertUrls(transport)
      if (await this.getByName(name)) throw new Error(`An MCP server named "${name}" already exists.`)
      const secrets = planServerSecrets(name, transport, NO_SECRETS); const now = new Date().toISOString()
      const row = {
        id, name, enabled, eager, trustReadOnlyHints, timeoutMs, transportType: transport.type,
        configJson: JSON.stringify(redact(name, transport, secrets)), toolPolicyJson: JSON.stringify(input.toolPolicy),
        revision: 1, lastStatus: null, lastError: null, lastToolCount: 0, lastSyncedAt: null, createdAt: now, updatedAt: now,
      }
      return this.withSecrets(id, secrets, NO_SECRETS, async () => hydrate(await this.db.mcpServer.create({ data: row })))
    })
  }
  update(id: string, input: McpServerUpdate): Promise<{ record: McpServerRecord; destinationChanged: boolean; previousUrl: string | null }> {
    return this.inOrder(id, async () => {
      const current = await this.getById(id)
      if (!current) throw new Error(`MCP server not found: ${id}`)
      const { transport = current.transport, enabled = current.enabled, eager = current.eager, toolPolicy = current.toolPolicy, trustReadOnlyHints = current.trustReadOnlyHints, timeoutMs = current.timeoutMs } = input
      assertUrls(transport)
      const previousUrl = 'url' in current.transport ? current.transport.url : null
      const isSameUrl = !('url' in transport) || (previousUrl !== null && normalizeMcpGrantUrl(previousUrl) === normalizeMcpGrantUrl(transport.url))
      const destinationChanged = transport.type !== current.transport.type || !isSameUrl
      const stored = await this.credentialsStore.getServerSecrets(id)
      const kept = destinationChanged ? NO_SECRETS : stored
    const secrets = input.transport === undefined ? stored : planServerSecrets(current.name, transport, kept)
      const record = await this.withSecrets(id, secrets, stored, async () => {
        const rows = await this.db.$queryRaw<DbRow>(`UPDATE "McpServer" SET "transportType" = ?, "enabled" = ?, "eager" = ?, "configJson" = ?, "toolPolicyJson" = ?, "trustReadOnlyHints" = ?, "timeoutMs" = ?, "revision" = "revision" + 1, "updatedAt" = ? WHERE "id" = ? AND "revision" = ? RETURNING *`, transport.type, enabled ? 1 : 0, eager ? 1 : 0, JSON.stringify(redact(current.name, transport, secrets)), JSON.stringify(toolPolicy), trustReadOnlyHints ? 1 : 0, timeoutMs, new Date().toISOString(), id, current.revision)
        if (!rows[0]) throw new Error(`MCP server changed concurrently during update: ${id}`)
        return hydrate(rows[0])
      })
      return { record, destinationChanged, previousUrl }
    })
  }
  setEnabled(id: string, enabled: boolean): Promise<McpServerRecord> {
    return this.inOrder(id, () => this.updateRow(id, `UPDATE "McpServer" SET "enabled" = ?, "revision" = "revision" + 1, "updatedAt" = ? WHERE "id" = ? RETURNING *`, enabled ? 1 : 0, new Date().toISOString(), id))
  }
  delete(id: string): Promise<boolean> {
    return this.inOrder(id, async () => {
      const rows = await this.db.$queryRaw<DbRow>(`DELETE FROM "McpServer" WHERE "id" = ? RETURNING "id"`, id)
      await this.credentialsStore.deleteServerSecrets(id)
      return rows.length === 1
    })
  }
  updateHealth(id: string, health: McpServerHealth): Promise<McpServerRecord> {
    const { lastStatus, lastError, lastToolCount, lastSyncedAt } = health
    return this.updateRow(id, `UPDATE "McpServer" SET "lastStatus" = ?, "lastError" = ?, "lastToolCount" = ?, "lastSyncedAt" = ?, "updatedAt" = ? WHERE "id" = ? RETURNING *`, lastStatus, lastError, lastToolCount, lastSyncedAt, new Date().toISOString(), id)
  }
  private async updateRow(id: string, sql: string, ...values: Array<string | number | null>): Promise<McpServerRecord> {
    const rows = await this.db.$queryRaw<DbRow>(sql, ...values)
    if (!rows[0]) throw new Error(`MCP server not found: ${id}`)
    return hydrate(rows[0])
  }
  /** Saves the secrets before the row that needs them, and puts the old ones back when the row cannot be written. */
  private async withSecrets(id: string, secrets: McpServerSecrets, previous: McpServerSecrets, writeRow: () => Promise<McpServerRecord>): Promise<McpServerRecord> {
    if (secrets === previous) return writeRow()
    await this.credentialsStore.saveServerSecrets(id, secrets)
    try { return await writeRow() } catch (error) {
      await this.credentialsStore.saveServerSecrets(id, previous).catch((cause: unknown) => { log.warn('[mcp] Failed to roll back MCP server secrets', cause) })
      throw error
    }
  }
  private async materialize(record: McpServerRecord): Promise<ExternalMcpServer> {
    return { record, transport: reveal(record.transport, await this.credentialsStore.getServerSecrets(record.id)) }
  }
}
