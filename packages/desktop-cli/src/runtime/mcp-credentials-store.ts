import type { DesktopConnectorStoredAuthRecord } from '@bitsentry-ce/core/features/connectors'
import { isSecretMcpHeader, type McpServerTransportConfig, type McpServerVariable } from '@bitsentry-ce/core/features/mcp'
import { MCP_STORE_KEY_PREFIX } from '@bitsentry-ce/core/features/connectors/connector-store-keys'
import { isRecord } from '@bitsentry-ce/core/shared/values'

const SECRETS_PREFIX = `${MCP_STORE_KEY_PREFIX}server:`
const OAUTH_PREFIX = `${MCP_STORE_KEY_PREFIX}oauth:`
const CORRUPT_SECRETS_MSG = 'Stored MCP credentials could not be read because the record is corrupt or unsupported. Nothing was changed.'
const CORRUPT_OAUTH_MSG = 'Stored MCP OAuth token could not be read because the record is corrupt or unsupported. Nothing was changed.'
/** Backing encrypted store operations required by {@link LocalMcpCredentialsStore}. */
export interface McpCredentialsBackend {
  get(key: string): Promise<DesktopConnectorStoredAuthRecord>
  getMany?(keys: readonly string[]): Promise<Map<string, DesktopConnectorStoredAuthRecord>>
  set(key: string, values: DesktopConnectorStoredAuthRecord): Promise<DesktopConnectorStoredAuthRecord>
  clear(key: string): Promise<void>
  clearByPrefix(prefix: string): Promise<void>
}
/** Secret values of one server: its environment variables or headers by name, and its OAuth client secret. */
export interface McpServerSecrets { variables: Record<string, string>; oauthClientSecret?: string }
interface SecretInput { value: string; valueRedacted?: boolean; storedAs?: { server: string } }
const hasText = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0
export function isSecretVariable({ sensitive, name }: McpServerVariable): boolean { return sensitive || isSecretMcpHeader(name) }

function secretsKey(serverId: string): string {
  const id = serverId.trim()
  if (!id) throw new Error('MCP server id is required.')
  return `${SECRETS_PREFIX}${id}:vars`
}
function assertGrantKey(grantKey: string): string {
  const key = grantKey.trim()
  if (!key.startsWith(OAUTH_PREFIX) || key.length <= OAUTH_PREFIX.length) throw new Error('Invalid MCP OAuth grant key.')
  return key
}
function parseSecrets(record: DesktopConnectorStoredAuthRecord): McpServerSecrets {
  if (Object.keys(record).length === 0) return { variables: {} }
  let parsed: unknown
  try { parsed = JSON.parse(String(record.payload)) } catch (error) { throw new Error(CORRUPT_SECRETS_MSG, { cause: error }) }
  const isText = (value: unknown): value is string => typeof value === 'string'
  if (!isRecord(parsed) || !isRecord(parsed.variables)) throw new Error(CORRUPT_SECRETS_MSG)
  const entries = Object.entries(parsed.variables).filter((entry): entry is [string, string] => isText(entry[1]))
  const { oauthClientSecret } = parsed
  if (entries.length !== Object.keys(parsed.variables).length || (oauthClientSecret !== undefined && !isText(oauthClientSecret))) throw new Error(CORRUPT_SECRETS_MSG)
  return { variables: Object.fromEntries(entries), ...(oauthClientSecret ? { oauthClientSecret } : {}) }
}
/** The new value, or the stored one when the form sent a placeholder for a secret of this same server. */
function newOrStored(input: SecretInput, server: string, stored: string | undefined): string | undefined {
  if (input.valueRedacted && (input.storedAs?.server ?? server) === server) return stored
  return hasText(input.value) ? input.value : undefined
}
/** Works out which secret values a server keeps when it is saved with this transport. */
export function planServerSecrets(server: string, transport: McpServerTransportConfig, stored: McpServerSecrets): McpServerSecrets {
  const variables = new Map<string, string>()
  for (const variable of (transport.type === 'stdio' ? transport.env : transport.headers).filter(isSecretVariable)) {
    const source = variable.storedAs?.variable ?? variable.name
    const value = newOrStored(variable, server, Object.hasOwn(stored.variables, source) ? stored.variables[source] : undefined)
    if (value !== undefined) variables.set(variable.name, value)
  }
  const clientSecret = transport.type === 'stdio' ? undefined : transport.oauth?.clientSecret
  const oauthClientSecret = clientSecret && newOrStored(clientSecret, server, stored.oauthClientSecret)
  return { variables: Object.fromEntries(variables), ...(oauthClientSecret === undefined ? {} : { oauthClientSecret }) }
}
/** Stores MCP server secrets and OAuth tokens in the encrypted OS-keychain credentials store. */
export class LocalMcpCredentialsStore {
  constructor(private readonly backend: McpCredentialsBackend) {}
  async getServerSecrets(serverId: string): Promise<McpServerSecrets> { return parseSecrets(await this.backend.get(secretsKey(serverId))) }
  async getManyServerSecrets(serverIds: readonly string[]): Promise<Map<string, McpServerSecrets>> {
    const out = new Map<string, McpServerSecrets>()
    if (serverIds.length === 0) return out
    const pairs = serverIds.map((id) => [id, secretsKey(id)] as const)
    const loaded = await this.readMany(pairs.map(([, key]) => key))
    for (const [id, key] of pairs) {
      try { out.set(id, parseSecrets(loaded.get(key) ?? {})) } catch { out.set(id, { variables: {} }) }
    }
    return out
  }
  async getManyOAuthTokens(grantKeys: readonly string[]): Promise<Map<string, string | null>> {
    const out = new Map<string, string | null>()
    if (grantKeys.length === 0) return out
    const keys = grantKeys.map(assertGrantKey)
    const loaded = await this.readMany(keys)
    for (const key of keys) {
      const record = loaded.get(key) ?? {}
      out.set(key, hasText(record.tokenJson) ? record.tokenJson : null)
    }
    return out
  }
  private async readMany(keys: readonly string[]): Promise<Map<string, DesktopConnectorStoredAuthRecord>> {
    if (this.backend.getMany) {
      try { return await this.backend.getMany(keys) } catch { return this.readEach(keys) }
    }
    return this.readEach(keys)
  }
  private async readEach(keys: readonly string[]): Promise<Map<string, DesktopConnectorStoredAuthRecord>> {
    const entries = await Promise.all(keys.map(async (key) => [key, await this.backend.get(key).catch(() => ({}))] as const))
    return new Map(entries)
  }
  async saveServerSecrets(serverId: string, secrets: McpServerSecrets): Promise<void> {
    const isEmpty = Object.keys(secrets.variables).length === 0 && secrets.oauthClientSecret === undefined
    if (isEmpty) await this.backend.clear(secretsKey(serverId))
    else await this.backend.set(secretsKey(serverId), { payload: JSON.stringify(secrets) })
  }
  async deleteServerSecrets(serverId: string): Promise<void> { await this.backend.clear(secretsKey(serverId)) }
  async getOAuthToken(grantKey: string): Promise<string | null> {
    const record = await this.backend.get(assertGrantKey(grantKey))
    if (Object.keys(record).length === 0) return null
    if (!hasText(record.tokenJson)) throw new Error(CORRUPT_OAUTH_MSG)
    return record.tokenJson
  }
  async setOAuthToken(grantKey: string, tokenJson: string): Promise<void> {
    const key = assertGrantKey(grantKey)
    try { JSON.parse(tokenJson) } catch (error) { throw new Error('MCP OAuth token payload must be valid JSON.', { cause: error }) }
    await this.backend.set(key, { tokenJson })
  }
  /** Removes every MCP server secret and OAuth grant from this device. */
  async clearAll(): Promise<void> { await this.backend.clearByPrefix(MCP_STORE_KEY_PREFIX) }
  async deleteOAuthToken(grantKey: string): Promise<void> { await this.backend.clear(assertGrantKey(grantKey)) }
}
