import { asFiniteNumber, asRecord, asString, type JsonObject, type ProviderStreamDelta } from '../types.js'
import type {
  AcpNormalizedToolStatus,
  AcpSessionEvent,
  AcpToolCallIdentity,
  AcpToolCallLocation,
} from './types.js'

const MAX_TOOL_CALL_IDENTITIES = 256
const MAX_CONTENT_TEXT_CHARS = 65_536
const TEXTY_TOOL_CONTENT_TYPES = new Set(['content', 'text', 'markdown', 'stdout', 'stderr'])

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function hasOwn(record: JsonObject, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key)
}

function capString(value: string): string {
  return value.length > MAX_CONTENT_TEXT_CHARS ? value.slice(0, MAX_CONTENT_TEXT_CHARS) : value
}

function extractTypedText(record: JsonObject): string | undefined {
  if (typeof record.text !== 'string') return undefined
  if (record.type === 'text') return capString(record.text)
  if (typeof record.type === 'string' && TEXTY_TOOL_CONTENT_TYPES.has(record.type)) {
    return capString(record.text)
  }
  return undefined
}

function extractSpecialContentText(record: JsonObject): string | undefined {
  if (record.type === 'diff') {
    const patch = asString(record.patch)
    if (patch !== undefined) return capString(patch)
    const filePath = asString(record.path)
    return filePath === undefined ? undefined : `diff: ${filePath}`
  }
  if (record.type === 'resource_link') {
    const uri = asString(record.uri)
    const safeUri = uri !== undefined && !uri.toLowerCase().startsWith('data:') ? uri : undefined
    const parts = [asString(record.title) ?? asString(record.name), asString(record.description), safeUri].filter(
      (part): part is string => part !== undefined,
    )
    return parts.length > 0 ? parts.join(', ') : undefined
  }
  if (record.type === 'image' || record.type === 'audio') {
    const mime = asString(record.mimeType) ?? record.type
    return `[ACP ${record.type} (${mime})]`
  }
  const resource = asRecord(record.resource)
  if (typeof resource?.text === 'string') return capString(resource.text)
  return undefined
}

export function extractAcpContentText(value: unknown): string | undefined {
  if (typeof value === 'string') {
    return value.length > 0 ? capString(value) : undefined
  }
  const record = asRecord(value)
  if (record === undefined) return undefined

  const direct = extractTypedText(record) ?? extractSpecialContentText(record)
  if (direct !== undefined) return direct
  if (Array.isArray(record.content)) return extractAcpContentListText(record.content)
  return extractAcpContentText(record.content)
}

export function extractAcpContentListText(value: unknown): string | undefined {
  const parts = asArray(value)
    .map(extractAcpContentText)
    .filter((part): part is string => part !== undefined && part.length > 0)
  return parts.length > 0 ? parts.join('\n') : undefined
}

function extractLocations(value: unknown): AcpToolCallLocation[] | undefined {
  const locations: AcpToolCallLocation[] = []
  for (const entry of asArray(value)) {
    const record = asRecord(entry)
    const filePath = asString(record?.path)
    if (filePath === undefined) continue
    const line = asFiniteNumber(record?.line)
    locations.push(line === undefined ? { path: filePath } : { path: filePath, line })
  }
  return locations.length > 0 ? locations : undefined
}

function mergeLocations(
  previous: AcpToolCallLocation[] | undefined,
  incoming: AcpToolCallLocation[] | undefined,
): AcpToolCallLocation[] | undefined {
  if (incoming === undefined) return previous
  if (previous === undefined) return incoming
  const seen = new Set(previous.map((loc) => `${loc.path}:${String(loc.line ?? '')}`))
  const merged = [...previous]
  for (const loc of incoming) {
    const key = `${loc.path}:${String(loc.line ?? '')}`
    if (!seen.has(key)) {
      seen.add(key)
      merged.push(loc)
    }
  }
  return merged
}

function normalizeToolStatus(
  rawStatus: unknown,
  fallback?: AcpNormalizedToolStatus,
): AcpNormalizedToolStatus | undefined {
  switch (rawStatus) {
    case 'pending':
      return 'pending'
    case 'in_progress':
    case 'running':
      return 'in_progress'
    case 'completed':
      return 'completed'
    case 'failed':
      return 'failed'
    case 'cancelled':
    case 'canceled':
      return 'cancelled'
    default:
      return fallback
  }
}

export class AcpToolCallRegistry {
  private readonly identitiesBySession = new Map<string, Map<string, AcpToolCallIdentity>>()

  recordSessionUpdate(params: unknown): void {
    const sessionUpdate = asRecord(params)
    const sessionId = asString(sessionUpdate?.sessionId)
    const update = asRecord(sessionUpdate?.update)
    if (
      update === undefined ||
      (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update')
    ) {
      return
    }

    const toolCallId = asString(update.toolCallId)
    if (sessionId === undefined || toolCallId === undefined) return

    const identities = this.identitiesBySession.get(sessionId) ?? new Map<string, AcpToolCallIdentity>()
    this.identitiesBySession.set(sessionId, identities)
    const previous = identities.get(toolCallId)
    const mergedLocations = mergeLocations(previous?.locations, extractLocations(update.locations))
    const identity: AcpToolCallIdentity = {
      name: asString(update.name) ?? asString(update.toolName) ?? previous?.name,
      title: asString(update.title) ?? previous?.title,
      kind: asString(update.kind) ?? previous?.kind,
      status: asString(update.status) ?? previous?.status,
      hasRawInput: previous?.hasRawInput === true || hasOwn(update, 'rawInput'),
      ...(mergedLocations === undefined ? {} : { locations: mergedLocations }),
    }
    identities.delete(toolCallId)
    identities.set(toolCallId, identity)

    while (identities.size > MAX_TOOL_CALL_IDENTITIES) {
      const oldestToolCallId = identities.keys().next().value
      if (oldestToolCallId === undefined) break
      identities.delete(oldestToolCallId)
    }
  }

  get(sessionId: string | undefined, toolCallId: string | undefined): AcpToolCallIdentity | undefined {
    if (sessionId === undefined || toolCallId === undefined) return undefined
    return this.identitiesBySession.get(sessionId)?.get(toolCallId)
  }

  sizeForSession(sessionId: string | undefined): number {
    if (sessionId === undefined) return 0
    return this.identitiesBySession.get(sessionId)?.size ?? 0
  }

  clear(): void {
    this.identitiesBySession.clear()
  }
}

function normalizeMessageOrThought(
  sessionId: string | undefined,
  update: JsonObject,
): AcpSessionEvent | null {
  switch (update.sessionUpdate) {
    case 'agent_message_chunk': {
      const text = extractAcpContentText(update.content)
      return text === undefined || text === '' ? null : { type: 'message_chunk', sessionId, text, messageId: asString(update.messageId) }
    }
    case 'agent_thought_chunk': {
      const text = extractAcpContentText(update.content)
      return text === undefined || text === '' ? null : { type: 'thought_chunk', sessionId, text }
    }
    case 'agent_message': {
      const text = extractAcpContentListText(update.content) ?? extractAcpContentText(update.content)
      return text === undefined || text === '' ? null : { type: 'message', sessionId, text, messageId: asString(update.messageId) }
    }
    case 'agent_thought': {
      const text = extractAcpContentListText(update.content) ?? extractAcpContentText(update.content)
      return text === undefined || text === '' ? null : { type: 'thought', sessionId, text }
    }
    default:
      return null
  }
}

function normalizeToolOrMetaUpdate(
  sessionId: string | undefined,
  discriminator: string,
  update: JsonObject,
): AcpSessionEvent | null {
  switch (discriminator) {
    case 'tool_call': {
      const rawName = update.name === null ? undefined : asString(update.name) ?? asString(update.toolName)
      return {
        type: 'tool_call',
        sessionId,
        toolCallId: asString(update.toolCallId),
        name: rawName,
        title: asString(update.title) ?? rawName ?? asString(update.kind) ?? 'Tool',
        kind: asString(update.kind),
        status: normalizeToolStatus(update.status, 'pending') ?? 'pending',
        contentText: extractAcpContentListText(update.content),
        locations: extractLocations(update.locations),
      }
    }
    case 'tool_call_update':
      return {
        type: 'tool_call_update',
        sessionId,
        toolCallId: asString(update.toolCallId),
        title: asString(update.title),
        kind: asString(update.kind),
        status: normalizeToolStatus(update.status),
        contentText: extractAcpContentListText(update.content),
        locations: extractLocations(update.locations),
      }
    case 'tool_call_content_chunk': {
      const text = extractAcpContentText(update.content)
      if (text === undefined || text === '') return null
      return { type: 'tool_call_content_chunk', sessionId, toolCallId: asString(update.toolCallId), text }
    }
    case 'config_option_update':
      return { type: 'config_options_updated', sessionId, rawConfigOptions: asArray(update.configOptions) }
    case 'usage_update':
      return {
        type: 'usage_updated',
        sessionId,
        used: asFiniteNumber(update.used),
        size: asFiniteNumber(update.size),
      }
    case 'terminal_output_chunk': {
      const text = asString(update.output) ?? extractAcpContentText(update.content)
      if (text === undefined || text === '') return null
      return { type: 'terminal_output_chunk', sessionId, terminalId: asString(update.terminalId), text }
    }
    case 'user_message_chunk':
    case 'user_message':
      return null
    default:
      return { type: 'unknown', sessionId, sessionUpdate: discriminator, raw: update }
  }
}

export function normalizeAcpSessionUpdate(params: unknown): AcpSessionEvent | null {
  const envelope = asRecord(params)
  const update = asRecord(envelope?.update)
  if (update === undefined) return null

  const sessionId = asString(envelope?.sessionId)
  const discriminator = asString(update.sessionUpdate)
  if (discriminator === undefined) return null

  return normalizeMessageOrThought(sessionId, update) ?? normalizeToolOrMetaUpdate(sessionId, discriminator, update)
}

function isTerminalToolStatus(
  status: AcpNormalizedToolStatus | undefined,
): status is 'completed' | 'failed' | 'cancelled' {
  return status === 'completed' || status === 'failed' || status === 'cancelled'
}

function resolveToolName(
  event: { sessionId?: string; toolCallId?: string; title?: string; kind?: string },
  registry?: AcpToolCallRegistry,
): string {
  const remembered = registry?.get(event.sessionId, event.toolCallId)
  return event.title ?? remembered?.title ?? remembered?.name ?? event.kind ?? remembered?.kind ?? 'Tool'
}

function toolCallEventToDeltas(
  event: Extract<AcpSessionEvent, { type: 'tool_call' }>,
): ProviderStreamDelta[] {
  const deltas: ProviderStreamDelta[] = []
  if (isTerminalToolStatus(event.status)) {
    deltas.push({ type: 'tool_end', toolName: event.title, status: event.status })
  } else {
    deltas.push({ type: 'tool_start', toolName: event.title, status: 'started' })
  }
  if (event.contentText !== undefined && event.contentText.length > 0) {
    deltas.push({ type: 'command_output', toolName: event.title, text: event.contentText })
  }
  return deltas
}

function toolCallUpdateEventToDeltas(
  event: Extract<AcpSessionEvent, { type: 'tool_call_update' }>,
  registry?: AcpToolCallRegistry,
): ProviderStreamDelta[] {
  const toolName = resolveToolName(event, registry)
  const deltas: ProviderStreamDelta[] = []
  if (event.contentText !== undefined && event.contentText.length > 0) {
    deltas.push({ type: 'command_output', toolName, text: event.contentText })
  }
  if (isTerminalToolStatus(event.status)) {
    deltas.push({ type: 'tool_end', toolName, status: event.status })
  }
  return deltas
}

function usageEventToDeltas(
  event: Extract<AcpSessionEvent, { type: 'usage_updated' }>,
): ProviderStreamDelta[] {
  if (event.used === undefined && event.size === undefined) return []
  const contextLimit = event.size !== undefined && event.size > 0 ? event.size : undefined
  return [
    {
      type: 'token_usage',
      tokenUsage: { inputTokens: 0, outputTokens: 0, contextTokens: event.used, contextLimit },
    },
  ]
}

export function acpSessionEventToStreamDeltas(
  event: AcpSessionEvent,
  registry?: AcpToolCallRegistry,
): ProviderStreamDelta[] {
  switch (event.type) {
    case 'message_chunk':
    case 'message':
      return event.text.length > 0 ? [{ type: 'text', text: event.text }] : []
    case 'thought_chunk':
    case 'thought':
      return event.text.length > 0 ? [{ type: 'reasoning', text: event.text }] : []
    case 'tool_call':
      return toolCallEventToDeltas(event)
    case 'tool_call_update':
      return toolCallUpdateEventToDeltas(event, registry)
    case 'tool_call_content_chunk':
      return [{ type: 'command_output', toolName: resolveToolName(event, registry), text: event.text }]
    case 'usage_updated':
      return usageEventToDeltas(event)
    case 'terminal_output_chunk':
      return [{ type: 'command_output', toolName: event.terminalId ?? 'terminal', text: event.text }]
    default:
      return []
  }
}

export function acpDeltasFromSessionUpdate(
  params: unknown,
  registry?: AcpToolCallRegistry,
): ProviderStreamDelta[] {
  const event = normalizeAcpSessionUpdate(params)
  return event === null ? [] : acpSessionEventToStreamDeltas(event, registry)
}
