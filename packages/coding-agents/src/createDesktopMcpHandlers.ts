import { z } from 'zod'
import { mcpServerConfigSchema, mcpServerUpdateSchema, type McpServerRecord, type McpServerSummary, type McpToolDescriptor } from '@bitsentry-ce/core/features/mcp'
import type { DesktopMcpImportJsonOutcome, DesktopMcpProbeResult, DesktopMcpRefreshToolsResult, DiscoveredAgentMcpServer } from '@bitsentry-ce/components/settings/mcp-servers-client'
import type { ExternalMcpGatewayService, ExternalMcpServerRepository } from './mcp/index.js'

const idSchema = z.object({ id: z.string().min(1) }).strict()
const toggleSchema = z.object({ id: z.string().min(1), enabled: z.boolean() }).strict()
const updateSchema = z.object({ id: z.string().min(1), data: mcpServerUpdateSchema }).strict()
const importSchema = z.object({ rawJson: z.string().min(1), enableImported: z.boolean().optional() }).strict()
const completeOAuthSchema = z.object({ id: z.string().min(1), callbackUrl: z.string().min(1).max(16_384) }).strict()

export interface DesktopMcpHandlerDependencies { repository: ExternalMcpServerRepository; gateway: ExternalMcpGatewayService }
export type DesktopMcpHandlers = {
  'mcpServers:list'(payload?: unknown): Promise<McpServerSummary[]>
  'mcpServers:get'(payload: unknown): Promise<McpServerRecord | null>
  'mcpServers:create'(payload: unknown): Promise<McpServerRecord>
  'mcpServers:update'(payload: unknown): Promise<McpServerRecord>
  'mcpServers:delete'(payload: unknown): Promise<{ deleted: boolean }>
  'mcpServers:toggleEnabled'(payload: unknown): Promise<McpServerRecord>
  'mcpServers:probe'(payload: unknown): Promise<DesktopMcpProbeResult>
  'mcpServers:refreshTools'(payload: unknown): Promise<DesktopMcpRefreshToolsResult>
  'mcpServers:listTools'(payload: unknown): Promise<McpToolDescriptor[]>
  'mcpServers:importJson'(payload: unknown): Promise<DesktopMcpImportJsonOutcome>
  'mcpServers:discoverAgentServers'(payload?: unknown): Promise<DiscoveredAgentMcpServer[]>
  'mcpServers:startOAuth'(payload: unknown): Promise<{ authorizationUrl: string; loopbackSupported: boolean }>
  'mcpServers:completeOAuth'(payload: unknown): Promise<{ signedInAt: string }>
  'mcpServers:signOutOAuth'(payload: unknown): Promise<{ signedOut: boolean }>
}

/** Creates main-process IPC handlers for managing external MCP servers and OAuth flows. */
export function createDesktopMcpHandlers({ repository, gateway }: DesktopMcpHandlerDependencies): DesktopMcpHandlers {
  return {
    'mcpServers:list': () => gateway.listServers({ includeDisabled: true }),
    'mcpServers:get': async (p) => repository.getById(idSchema.parse(p).id),
    'mcpServers:create': async (p) => {
      const record = await repository.create(mcpServerConfigSchema.parse(p))
      await gateway.notifyServerChanged(record.id)
      return record
    },
    'mcpServers:update': async (p) => {
      const { id, data } = updateSchema.parse(p)
      const { record, destinationChanged, previousUrl } = await repository.update(id, data)
      if (destinationChanged && previousUrl !== null) { await gateway.signOutOAuthGrant(record.name, previousUrl) }
      await gateway.notifyServerChanged(id, destinationChanged ? previousUrl : undefined)
      return record
    },
    'mcpServers:delete': async (p) => {
      const { id } = idSchema.parse(p)
      const rec = await repository.getById(id)
      if (rec && rec.transport.type !== 'stdio') await gateway.signOutOAuth(id)
      const deleted = await repository.delete(id)
      await gateway.notifyServerChanged(id)
      return { deleted }
    },
    'mcpServers:toggleEnabled': async (p) => { const { id, enabled } = toggleSchema.parse(p); const record = await repository.setEnabled(id, enabled); await gateway.notifyServerChanged(id); return record },
    'mcpServers:probe': async (p) => { const r = await gateway.probeServer(idSchema.parse(p).id); return { status: r.status === 'connected' || r.status === 'auth_required' || r.status === 'error' ? r.status : 'unreachable', latencyMs: r.durationMs, toolCount: r.toolCount, ...(r.error ? { error: r.error } : {}) } },
    'mcpServers:refreshTools': async (p) => { const { id } = idSchema.parse(p); const tools = await gateway.refreshServerTools(id); const rec = await repository.getById(id); return { tools, toolCount: tools.length, syncedAt: rec?.lastSyncedAt ?? new Date().toISOString() } },
    'mcpServers:listTools': (p) => gateway.listServerTools(idSchema.parse(p).id),
    'mcpServers:importJson': async (p) => { const { rawJson, enableImported = false } = importSchema.parse(p); return gateway.importJson(rawJson, enableImported) },
    'mcpServers:discoverAgentServers': () => gateway.discoverAgentServers(),
    'mcpServers:startOAuth': async (p) => { const s = await gateway.startOAuth(idSchema.parse(p).id, { mode: 'loopback', openBrowser: false }); if (s.waitForCallback) { s.waitForCallback().catch(() => undefined) } return { authorizationUrl: s.authorizationUrl, loopbackSupported: s.mode === 'loopback' && s.waitForCallback !== undefined } },
    'mcpServers:completeOAuth': async (p) => { const { id, callbackUrl } = completeOAuthSchema.parse(p); await gateway.completeOAuth(id, callbackUrl); return { signedInAt: new Date().toISOString() } },
    'mcpServers:signOutOAuth': async (p) => { await gateway.signOutOAuth(idSchema.parse(p).id); return { signedOut: true } },
  }
}
