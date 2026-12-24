import type { JsonObject, JsonValue, ToolJsonSchema } from './json.types.js'
/**
 * Agent LLM Adapter Service
 *
 * Main-process LLM client for agentic tool execution.
 * Guardrails:
 * - API keys are loaded from a dedicated local auth store on demand
 * - Streaming responses for real-time agent feedback
 * - Tool-calling support for agentic workflows
 */
import type {
  LocalAiExecutionResult,
  LocalAiProviderKey,
  LocalAiStreamDelta,
} from './types.js'
import {
  agentToolCallSchema,
  type AgentToolCall,
  type AgentToolProtocol,
  type AgentToolResultEnvelope,
  type HostToolContext,
} from '@bitsentry-ce/core/features/agent-runtime'
import { answerCutError, asRecord } from '@bitsentry-ce/agent-providers'
import { codingAgentsLogger as log } from './logger.js'
import {
  getCatalogModel,
  getCatalogModelIds,
  getModelContextWindowLimit,
  resolveCatalogModel,
} from '@bitsentry-ce/core/features/llm/modelCatalog'
import { ProviderReplyError, redactError } from '@bitsentry-ce/agent-providers/process'
import { PROVIDER_PRIORITY } from '@bitsentry-ce/components/desktop/codingAgentPriority'
import { NO_LLM_PROVIDER_CONFIGURED_MESSAGE } from '@bitsentry-ce/core/features/agent-runtime/types'
import { withoutProviderReply } from './without-provider-reply.js'
import { SecureRedactor } from '@bitsentry-ce/core/features/runbooks/shared'
import { z } from 'zod'

export const llmProviderKeySchema = z.enum([
  'groq',
  'kilocode',
  'openai',
  'anthropic',
  'gemini',
  'openrouter',
  'claude_code',
  'codex',
  'opencode',
  'antigravity',
])

export type LlmProviderKey = z.infer<typeof llmProviderKeySchema>

const CLI_PROVIDER_RESOLUTION_ORDER: readonly LlmProviderKey[] = [
  'claude_code',
  'codex',
  'opencode',
  'antigravity',
]

let cliProvidersByModelId: Map<string, LlmProviderKey[]> | undefined

function getCliProvidersByModelId(): Map<string, LlmProviderKey[]> {
  if (cliProvidersByModelId === undefined) {
    cliProvidersByModelId = new Map()
    for (const providerKey of CLI_PROVIDER_RESOLUTION_ORDER) {
      for (const modelId of getCatalogModelIds(providerKey)) {
        const key = modelId.trim().toLowerCase()
        const providers = cliProvidersByModelId.get(key) ?? []
        providers.push(providerKey)
        cliProvidersByModelId.set(key, providers)
      }
    }
  }
  return cliProvidersByModelId
}

export type AgentLlmSettingsStore = {
  setting: {
    findUnique(args: { where: { key: string } }): Promise<{ value: string | null } | null>
  }
}

export type RawAgentLlmSettingsStore = {
  setting: {
    findUnique(args: { where: { key: string } }): Promise<{ value?: unknown } | null>
  }
}

export function createAgentLlmSettingsStore(
  store: RawAgentLlmSettingsStore,
): AgentLlmSettingsStore {
  return {
    setting: {
      async findUnique(args) {
        const row = await store.setting.findUnique(args)
        if (row === null || typeof row !== 'object' || !('value' in row)) return null
        return { value: typeof row.value === 'string' ? row.value : null }
      },
    },
  }
}

export function createDesktopAgentLlmAdapter(
  store: RawAgentLlmSettingsStore,
  llmProviderCredentialsStore?: AgentLlmCredentialsStore,
): AgentLlmAdapterService {
  return new AgentLlmAdapterService(createAgentLlmSettingsStore(store), llmProviderCredentialsStore)
}

export type AgentLlmCredentialsStore = {
  getApiKey(providerKey: LlmProviderKey): Promise<string | null | undefined>
}

const NOOP_LLM_CREDENTIALS_STORE: AgentLlmCredentialsStore = {
  getApiKey: () => Promise.resolve(null),
}

export interface LocalAiProviderPort {
  isReady(provider: LocalAiProviderKey): boolean
  listModels(provider: LocalAiProviderKey): Promise<string[]>
  execute(
    provider: LocalAiProviderKey,
    prompt: string,
    abortController: AbortController,
    onDelta?: (delta: LocalAiStreamDelta) => void,
    cwd?: string,
    model?: string,
    accessLevel?: 'auto-accept-edits' | 'full-access',
    traitValues?: Record<string, string | boolean>,
    hostToolContext?: HostToolContext,
    systemPrompt?: string,
  ): Promise<LocalAiExecutionResult>
}

type LocalAiAccessLevel = Parameters<LocalAiProviderPort['execute']>[6]

export interface ChatImageAttachment {
  type: 'image'
  name: string
  mimeType: string
  dataUrl: string
}

export type ChatContentPart =
  | { type: 'text'; text: string }
  | { type: 'image'; image: ChatImageAttachment }

export interface LlmSelection {
  providerKey?: LlmProviderKey
  model?: string
  thinkingEnabled?: boolean
}

/**
 * Chat message for LLM conversation.
 */
export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string | ChatContentPart[]
  toolCallId?: string
  toolCalls?: ToolCall[]
  toolResult?: AgentToolResultEnvelope
}

/**
 * Tool call from LLM response.
 */
export type ToolCall = AgentToolCall

/**
 * Tool definition for LLM consumption.
 */
export interface LlmToolDefinition {
  name: string
  description: string
  /**
   * Shared and cached across turns: the agent runtime compiles each tool schema once, and the Gemini
   * adapter caches its sanitized copy by this object's identity. Treat it as read-only; copy it before
   * changing it.
   */
  inputSchema: ToolJsonSchema
}

/**
 * Streaming delta callback.
 */
export type OnDelta = (delta: {
  type: 'text' | 'tool_call' | 'reasoning' | 'command_output'
  text?: string
  toolCall?: { id: string; name: string; args: JsonObject }
} | {
  type: 'token_usage'
  tokenUsage: NonNullable<ChatResponse['tokenUsage']>
} | {
  /** The running coding agent turn can take a steer, or no longer can when null. */
  type: 'steer_handle'
  steer: ((text: string) => Promise<void>) | null
}) => void

/**
 * LLM chat request with tools.
 */
export interface ChatWithToolsInput {
  messages: ChatMessage[]
  tools?: LlmToolDefinition[]
  signal: AbortSignal
  onDelta?: OnDelta
  llm?: LlmSelection
  accessLevel?: 'auto-accept-edits' | 'full-access'
  traitValues?: Record<string, string | boolean>
  hostToolContext?: HostToolContext
}

/**
 * LLM chat response.
 */
export interface ChatResponse {
  content: string
  toolCalls?: ToolCall[]
  toolProtocol: AgentToolProtocol
  tokenUsage?: {
    inputTokens: number
    outputTokens: number
    contextTokens?: number
    contextLimit?: number
  }
  /** Why the content has no end. */
  error?: string
}

const DEFAULT_MODELS: Record<LlmProviderKey, string> = {
  groq: 'openai/gpt-oss-120b',
  kilocode: 'kilo-auto/frontier',
  openai: 'gpt-4.1-mini',
  anthropic: 'claude-sonnet-4-20250514',
  gemini: 'gemini-2.5-flash',
  openrouter: 'openai/gpt-4.1',
  claude_code: 'claude-sonnet-4-6',
  codex: 'gpt-5.4',
  opencode: 'openai/gpt-5',
  antigravity: 'gemini-4-neon',
}

const DEFAULT_BASE_URLS: Record<LlmProviderKey, string> = {
  groq: 'https://api.groq.com/openai/v1',
  kilocode: 'https://api.kilo.ai/api/gateway',
  openai: 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com',
  gemini: 'https://generativelanguage.googleapis.com',
  openrouter: 'https://openrouter.ai/api/v1',
  claude_code: '',
  codex: '',
  opencode: '',
  antigravity: '',
}

/** Where requests to a provider start: no slash at the end, and no version for the providers whose paths add it. */
export function resolveProviderBaseUrl(providerKey: LlmProviderKey, configuredUrl: string | undefined): string {
  let url = configuredUrl?.trim() || DEFAULT_BASE_URLS[providerKey]
  while (url.endsWith('/')) url = url.slice(0, -1)
  if (providerKey === 'anthropic' || providerKey === 'gemini') return url.replace(/\/v1(?:beta)?$/i, '')
  return url
}

const OPENAI_COMPATIBLE_PROVIDERS = new Set<LlmProviderKey>(['openai', 'groq', 'kilocode', 'openrouter'])
const OPENAI_GPT5_PATTERN = /^gpt-5(?:[.-]|$)/i
const OPENAI_GPT51_PATTERN = /^gpt-5\.1(?:[.-]|$)/i
/** GPT-5.6 and each later GPT, so that the next model number needs no change here. */
const OPENAI_GPT56_OR_LATER_PATTERN = /^gpt-(?:5\.(?:[6-9]|\d\d)|[6-9]|1\d)/i
const OPENAI_O_FAMILY_PATTERN = /^o[134](?:[.-]|$)/i
/** OpenAI counts the reasoning in this limit and advises 25,000, or a high effort can end without an answer. */
const OPENAI_REASONING_OUTPUT_LIMIT = 25_000

const OPENAI_EFFORT_MAP = new Map<string, string>([
  ['none', 'none'], ['minimal', 'minimal'], ['low', 'low'], ['medium', 'medium'],
  ['high', 'high'], ['xhigh', 'high'], ['max', 'high'], ['ultrathink', 'high'],
])

const ROUTED_REASONING_EFFORTS: ReadonlyArray<{
  provider: LlmProviderKey
  match: (modelId: string) => boolean
  efforts: readonly string[]
}> = [
  { provider: 'groq', match: (m) => /^openai\/gpt-oss-(?:20b|120b)$/.test(m), efforts: ['low', 'medium', 'high'] },
  { provider: 'kilocode', match: (m) => m === 'anthropic/claude-opus-4.6', efforts: ['low', 'medium', 'high', 'max'] },
  { provider: 'kilocode', match: (m) => m === 'openai/gpt-5.2', efforts: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'] },
  { provider: 'openrouter', match: (m) => m === 'openai/gpt-5.2', efforts: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'] },
  { provider: 'openrouter', match: (m) => m === 'openai/o3', efforts: ['low', 'medium', 'high'] },
  { provider: 'openrouter', match: (m) => m === 'anthropic/claude-opus-4', efforts: ['low', 'medium', 'high', 'max'] },
]

function isLocalAiProviderKey(providerKey: LlmProviderKey): providerKey is LocalAiProviderKey {
  return CLI_PROVIDER_RESOLUTION_ORDER.includes(providerKey)
}

type OpenAiReasoningParams = { reasoning_effort?: string }

function getRoutedEffortParam(providerKey: LlmProviderKey, model: string, effortLevel: string): OpenAiReasoningParams {
  const modelId = model.trim().toLowerCase()
  const rule = ROUTED_REASONING_EFFORTS.find((r) => r.provider === providerKey && r.match(modelId))
  return rule?.efforts.includes(effortLevel) === true ? { reasoning_effort: effortLevel } : {}
}

function getOpenAiReasoningParams(
  providerKey: LlmProviderKey,
  model: string,
  thinkingEnabled: boolean | undefined,
  effortLevel?: string,
): OpenAiReasoningParams {
  if (!OPENAI_COMPATIBLE_PROVIDERS.has(providerKey)) return {}
  if (providerKey !== 'openai') {
    return effortLevel ? getRoutedEffortParam(providerKey, model, effortLevel) : {}
  }
  const trimmed = model.trim()
  if (OPENAI_GPT56_OR_LATER_PATTERN.test(trimmed)) return { reasoning_effort: getCatalogEffort(trimmed, effortLevel) }
  if (effortLevel) {
    const mapped = OPENAI_EFFORT_MAP.get(effortLevel)
    if (mapped !== undefined) return { reasoning_effort: mapped }
  }
  if (thinkingEnabled === undefined) return {}
  if (OPENAI_O_FAMILY_PATTERN.test(trimmed)) return {}
  if (thinkingEnabled) return { reasoning_effort: 'medium' }
  const useNone = !OPENAI_GPT5_PATTERN.test(trimmed) || OPENAI_GPT51_PATTERN.test(trimmed)
  return { reasoning_effort: useNone ? 'none' : 'minimal' }
}

/** The chosen effort if the catalog offers it for this model, otherwise the default of the model. */
function getCatalogEffort(model: string, effortLevel: string | undefined): string {
  const option = getCatalogModel('openai', model)?.composerOptions?.find((candidate) => candidate.id === 'effort')
  const choices = option?.type === 'select' ? option.options : []
  const choice = choices.find(({ value }) => value === effortLevel) ?? choices.find(({ isDefault }) => isDefault === true)
  return choice?.value ?? 'medium'
}

function parseDataUrl(dataUrl: string) {
  const match = dataUrl.match(/^data:([^;]+);base64,(.+)$/)
  if (match === null) {
    throw new Error('Invalid image attachment format. Expected base64 data URL.')
  }
  return { mediaType: match[1], base64: match[2] }
}

function normalizeTextContent(content: string | ChatContentPart[]): string {
  if (typeof content === 'string') return content
  return content
    .filter((part): part is Extract<ChatContentPart, { type: 'text' }> => part.type === 'text')
    .map((part) => part.text)
    .join('\n')
}

function toOpenAiMessageContent(content: string | ChatContentPart[]): string | Array<JsonObject> {
  if (typeof content === 'string') return content
  return content.map((part): JsonObject => {
    if (part.type === 'text') {
      return { type: 'text', text: part.text }
    }
    return {
      type: 'image_url',
      image_url: {
        url: part.image.dataUrl,
      },
    }
  })
}

function toOpenAiResponsesContent(content: string | ChatContentPart[]): string | Array<JsonObject> {
  if (typeof content === 'string') return content
  return content.map((part): JsonObject => {
    if (part.type === 'text') {
      return { type: 'input_text', text: part.text }
    }
    return {
      type: 'input_image',
      image_url: part.image.dataUrl,
    }
  })
}

function toOpenAiResponsesInput(messages: ChatMessage[]): Array<JsonObject> {
  return messages.flatMap((message): Array<JsonObject> => {
    if (message.role === 'tool') {
      return [{
        type: 'function_call_output',
        call_id: getRequiredToolCallId(message, 'OpenAI Responses'),
        output: normalizeTextContent(message.content),
      }]
    }

    if (message.role === 'assistant' && message.toolCalls !== undefined && message.toolCalls.length > 0) {
      const text = normalizeTextContent(message.content)
      return [
        ...(text.length > 0 ? [{ role: 'assistant', content: text }] : []),
        ...message.toolCalls.map((toolCall) => ({
          type: 'function_call',
          call_id: toolCall.id,
          name: toolCall.name,
          arguments: JSON.stringify(toolCall.args),
        })),
      ]
    }

    return [{
      role: message.role,
      content: toOpenAiResponsesContent(message.content),
    }]
  })
}

function toAnthropicContent(content: string | ChatContentPart[]): string | Array<JsonObject> {
  if (typeof content === 'string') return content.length > 0 ? content : []
  return content.flatMap((part): Array<JsonObject> => {
    if (part.type === 'text') {
      return part.text.length > 0 ? [{ type: 'text', text: part.text }] : []
    }
    const { mediaType, base64 } = parseDataUrl(part.image.dataUrl)
    return [{
      type: 'image',
      source: {
        type: 'base64',
        media_type: mediaType,
        data: base64,
      },
    }]
  })
}

function toGeminiParts(content: string | ChatContentPart[]): Array<JsonObject> {
  if (typeof content === 'string') {
    return [{ text: content }]
  }

  return content.map((part): JsonObject => {
    if (part.type === 'text') {
      return { text: part.text }
    }
    const { mediaType, base64 } = parseDataUrl(part.image.dataUrl)
    return {
      inlineData: {
        mimeType: mediaType,
        data: base64,
      },
    }
  })
}

function createNativeToolCall(value: unknown, providerLabel: string): ToolCall | null {
  const parsed = agentToolCallSchema.safeParse(value)
  if (parsed.success) return parsed.data
  log.warn(`[agent-llm] Ignoring invalid ${providerLabel} native tool call`)
  return null
}

interface SseEvent {
  event?: string
  data: string
}

interface OpenAiStreamingToolCallFragment {
  id?: string
  name?: string
  argumentsText: string
}

type OpenAiStreamingDelta = {
  content?: string | null
  tool_calls?: Array<{
    index?: number
    id?: string
    function?: {
      name?: string
      arguments?: string
    }
  }>
}

type OpenAiStreamingChunk = {
  choices?: Array<{ delta?: OpenAiStreamingDelta; finish_reason?: string | null }>
  error?: unknown
  usage?: { prompt_tokens?: number; completion_tokens?: number }
}

type OpenAiCompletionPayload = {
  choices?: Array<{
    finish_reason?: string | null
    message?: {
      content?: string | null
      tool_calls?: Array<{
        id: string
        function: {
          name: string
          arguments: string
        }
      }>
    }
  }>
  usage?: { prompt_tokens?: number; completion_tokens?: number }
}

type OpenAiResponsesPayload = {
  output?: Array<{
    type?: string
    id?: string
    call_id?: string
    name?: string
    arguments?: string
    content?: Array<{ type?: string; text?: string }>
  }>
  output_text?: string | null
  status?: string
  usage?: { input_tokens?: number; output_tokens?: number }
}

function parseSseEvent(rawEvent: string): SseEvent | null {
  const dataLines: string[] = []
  let event: string | undefined
  for (const line of rawEvent.split('\n')) {
    if (line.length === 0 || line.startsWith(':')) continue
    if (line.startsWith('event:')) event = line.slice(6).trim()
    else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart())
  }
  return dataLines.length === 0 ? null : { event, data: dataLines.join('\n') }
}

async function* iterateSseEvents(stream: ReadableStream<Uint8Array>): AsyncGenerator<SseEvent> {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let buffer = ''

  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      let chunk = decoder.decode(value, { stream: true })
      const searchStart = Math.max(0, buffer.length - 2)
      if (buffer.endsWith('\r') && chunk.startsWith('\n')) {
        buffer = `${buffer.slice(0, -1)}\n`
        chunk = chunk.slice(1)
      }
      buffer += chunk.replace(/\r\n/g, '\n')
      let searchFrom = searchStart

      let boundary = buffer.indexOf('\n\n', searchFrom)
      while (boundary !== -1) {
        const event = parseSseEvent(buffer.slice(0, boundary))
        buffer = buffer.slice(boundary + 2)
        searchFrom = 0
        if (event !== null) yield event
        boundary = buffer.indexOf('\n\n', searchFrom)
      }
    }

    buffer += decoder.decode().replace(/\r\n/g, '\n')
    const rawEvent = buffer.trim()
    if (rawEvent.length === 0) return
    const event = parseSseEvent(rawEvent)
    if (event !== null) yield event
  } finally {
    reader.releaseLock()
  }
}

function parseJsonObject(value: string, context: string): JsonObject {
  const normalized = value.trim()
  if (normalized.length === 0) return {}
  try {
    return asRecord(JSON.parse(normalized) as unknown) ?? {}
  } catch (error) {
    log.warn(`[agent-llm] Failed to parse ${context}:`, error)
    return {}
  }
}

function createLocalAiDeltaHandler(onDelta: OnDelta | undefined): (delta: LocalAiStreamDelta) => void {
  return (delta) => {
    if (delta.type === 'token_usage') {
      onDelta?.({ type: 'token_usage', tokenUsage: delta.tokenUsage })
      return
    }
    if (delta.type === 'steer_handle') {
      onDelta?.(delta)
      return
    }
    if (delta.type === 'text' && delta.text !== undefined && delta.text.length > 0) {
      onDelta?.({ type: 'text', text: delta.text })
    }
  }
}

function toTokenUsage(
  providerKey: LlmProviderKey,
  model: string,
  inputTokens: number | undefined,
  outputTokens = 0,
): ChatResponse['tokenUsage'] {
  if (inputTokens === undefined) return undefined
  return {
    inputTokens,
    outputTokens,
    contextTokens: inputTokens + outputTokens,
    contextLimit: getModelContextWindowLimit(getCatalogModel(providerKey, model), {}),
  }
}

function getRequiredToolCallId(m: ChatMessage, providerLabel: string): string {
  if (m.toolCallId !== undefined && m.toolCallId.length > 0) return m.toolCallId
  throw new Error(`${providerLabel} tool result is missing tool call id`)
}

function getRequestEndpoint(url: string): string {
  try {
    return new URL(url).pathname
  } catch {
    return url.split('?')[0] ?? url
  }
}

function getNestedValue(value: unknown, path: readonly string[]): JsonValue | undefined {
  let current = value as JsonValue | undefined
  for (const key of path) {
    if (current === null || typeof current !== 'object') return undefined
    current = (current as JsonObject)[key]
  }
  return current
}

const EFFORT_PARAMETERS: ReadonlyArray<{ name: string; path: readonly string[] }> = [
  { name: 'reasoning_effort', path: ['reasoning_effort'] },
  { name: 'reasoning.effort', path: ['reasoning', 'effort'] },
  { name: 'output_config.effort', path: ['output_config', 'effort'] },
  { name: 'thinking.budget_tokens', path: ['thinking', 'budget_tokens'] },
  { name: 'generationConfig.thinkingConfig.thinkingLevel', path: ['generationConfig', 'thinkingConfig', 'thinkingLevel'] },
]

function logEffortEvidence(provider: string, model: string, endpoint: string, requestBody: unknown): void {
  const matchedParameter = EFFORT_PARAMETERS.find(({ path }) => getNestedValue(requestBody, path) !== undefined)
  const effort = matchedParameter === undefined ? null : getNestedValue(requestBody, matchedParameter.path)
  // Deliberately log only provider-safe routing metadata. Never include the prompt, API key, headers, or response content.
  log.info('[effort-evidence]', {
    provider,
    model,
    endpoint,
    effort,
    parameter: matchedParameter?.name ?? null,
  })
}

async function postProviderJson(request: {
  url: string
  headers: HeadersInit
  requestBody: unknown
  signal: AbortSignal
  providerLabel: string
  provider: string
  model: string
  endpoint: string
}): Promise<Response> {
  logEffortEvidence(request.provider, request.model, request.endpoint, request.requestBody)
  const response = await fetch(request.url, {
    method: 'POST',
    headers: request.headers,
    body: JSON.stringify(request.requestBody),
    signal: request.signal,
  })
  if (!response.ok) {
    const body = await response.text().catch(() => '')
    const suffix = body.length > 0 ? ` - ${body}` : ''
    throw new ProviderReplyError(`${request.providerLabel} request failed: ${String(response.status)} ${response.statusText}${suffix}`)
  }
  return response
}

function logCliEffortEvidence(
  provider: string,
  model: string,
  traitValues: Record<string, string | boolean> | undefined,
): void {
  const effort = typeof traitValues?.effort === 'string' ? traitValues.effort : null
  log.info('[effort-evidence]', {
    provider,
    model,
    endpoint: 'cli',
    effort,
    parameter: effort === null ? null : 'traitValues.effort',
  })
}

const ANTHROPIC_MANUAL_THINKING_BUDGETS = {
  low: 1024,
  medium: 1536,
  high: 2048,
  max: 3072,
} as const

type AnthropicEffort = keyof typeof ANTHROPIC_MANUAL_THINKING_BUDGETS

function getAnthropicEffort(effortLevel: string | undefined): AnthropicEffort {
  if (effortLevel === 'xhigh' || effortLevel === 'ultrathink') return 'max'
  if (effortLevel !== undefined && effortLevel in ANTHROPIC_MANUAL_THINKING_BUDGETS) {
    return effortLevel as AnthropicEffort
  }
  return 'high'
}

const ADAPTIVE_ANTHROPIC_THINKING_PATTERN =
  /^claude-(?:opus|sonnet|haiku|fable|mythos)-(?:4[-.](?:[6-9]|[1-9]\d)|[5-9]\d*)(?:-|$)/

function getAnthropicThinkingConfig(
  model: string,
  thinkingEnabled: boolean | undefined,
  effortLevel: string | undefined,
): JsonObject {
  if (thinkingEnabled !== true) return {}
  const effort = getAnthropicEffort(effortLevel)
  if (ADAPTIVE_ANTHROPIC_THINKING_PATTERN.test(model)) {
    return { thinking: { type: 'adaptive' }, output_config: { effort } }
  }
  return { thinking: { type: 'enabled', budget_tokens: ANTHROPIC_MANUAL_THINKING_BUDGETS[effort] } }
}

const GEMINI_SCHEMA_ALLOWED_KEYS = new Set([
  'type',
  'format',
  'title',
  'description',
  'nullable',
  'enum',
  'items',
  'properties',
  'required',
  'propertyOrdering',
  'minItems',
  'maxItems',
  'minProperties',
  'maxProperties',
  'minimum',
  'maximum',
  'minLength',
  'maxLength',
  'pattern',
])

function resolveGeminiSchemaReference(root: JsonObject, reference: string): JsonValue | undefined {
  if (!reference.startsWith('#/')) return undefined
  return reference
    .slice(2)
    .split('/')
    .map((part) => part.replaceAll('~1', '/').replaceAll('~0', '~'))
    .reduce<JsonValue | undefined>((value, part) => asRecord(value)?.[part], root)
}

function sanitizeGeminiSchema(
  schema: ToolJsonSchema,
): JsonObject {
  const root = schema as JsonObject
  const visit = (
    value: JsonValue,
    resolvingReferences: Set<string>,
    preserveObjectKeys = false,
  ): JsonValue => {
    if (Array.isArray(value)) {
      return value.map((item) => visit(item, resolvingReferences) ?? null)
    }

    if (value === null || typeof value !== 'object') {
      return value
    }

    const { type } = value
    if (Array.isArray(type)) {
      return visit({ ...value, type: type.find((name) => name !== 'null') ?? null, nullable: type.includes('null') }, resolvingReferences)
    }

    const reference = value.$ref
    if (typeof reference === 'string') {
      const siblings = Object.fromEntries(
        Object.entries(value).filter(([key]) => key !== '$ref'),
      )
      if (resolvingReferences.has(reference)) {
        return visit({ type: 'object', ...siblings }, resolvingReferences)
      }

      const resolved = resolveGeminiSchemaReference(root, reference)
      if (resolved !== undefined) {
        let resolvedWithSiblings = siblings
        if (resolved !== null && typeof resolved === 'object' && !Array.isArray(resolved)) {
          resolvedWithSiblings = { ...resolved, ...siblings }
        }
        return visit(resolvedWithSiblings, new Set([...resolvingReferences, reference]))
      }
    }

    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => preserveObjectKeys || GEMINI_SCHEMA_ALLOWED_KEYS.has(key))
        .map(([key, child]) => [
          key,
          visit(child, resolvingReferences, key === 'properties'),
        ]),
    )
  }

  return visit(root, new Set()) as JsonObject
}

const geminiSchemaCache = new WeakMap<ToolJsonSchema, JsonObject>()

function toCachedGeminiSchema(schema: ToolJsonSchema): JsonObject {
  const cached = geminiSchemaCache.get(schema)
  if (cached !== undefined) return cached
  const sanitized = sanitizeGeminiSchema(schema)
  geminiSchemaCache.set(schema, sanitized)
  return sanitized
}

const GEMINI_3_THINKING_LEVELS = new Set(['minimal', 'low', 'medium', 'high'])

function getGeminiGenerationConfig(
  model: string,
  thinkingEnabled: boolean | undefined,
  traitValues?: Record<string, string | boolean>,
): JsonObject | undefined {
  if (model.startsWith('gemini-3')) {
    const selectedLevel = traitValues?.thinkingLevel
    const thinkingLevel = typeof selectedLevel === 'string' && GEMINI_3_THINKING_LEVELS.has(selectedLevel) ? selectedLevel : 'high'
    return { thinkingConfig: { thinkingLevel } }
  }
  if (thinkingEnabled === undefined) return undefined
  return { thinkingConfig: { thinkingBudget: thinkingEnabled ? -1 : 0 } }
}

type OpenAiStreamingState = {
  content: string
  tokenUsage: ChatResponse['tokenUsage']
  toolCallsByIndex: Map<number, OpenAiStreamingToolCallFragment>
  finishReason?: string
}

export class AgentLlmAdapterService {
  private localAiProvider?: LocalAiProviderPort

  constructor(
    private readonly db: AgentLlmSettingsStore,
    private readonly llmProviderCredentialsStore: AgentLlmCredentialsStore = NOOP_LLM_CREDENTIALS_STORE,
  ) {}

  setLocalAiProvider(provider: LocalAiProviderPort): void {
    this.localAiProvider = provider
  }

  private async getProvider(overrideProviderKey?: LlmProviderKey): Promise<LlmProviderKey | null> {
    if (overrideProviderKey !== undefined) return overrideProviderKey
    const setting = await this.db.setting.findUnique({ where: { key: 'llm.provider' } })
    const provider = setting?.value?.trim()
    if (provider === undefined || !(provider in DEFAULT_MODELS)) return null
    const primary = provider as LlmProviderKey
    // After the primary is deleted, another connected provider answers until the user picks a new one.
    for (const candidate of [primary, ...PROVIDER_PRIORITY]) {
      const isCli = isLocalAiProviderKey(candidate)
      if (isCli && (candidate === primary || this.localAiProvider?.isReady(candidate) === true)) return candidate
      if (!isCli && (await this.getApiKey(candidate))) return candidate
    }
    return null
  }

  private async getApiKey(providerKey: LlmProviderKey): Promise<string | undefined> {
    if (isLocalAiProviderKey(providerKey)) return undefined
    return (await this.llmProviderCredentialsStore.getApiKey(providerKey))?.trim()
  }

  private async getBaseUrl(providerKey: LlmProviderKey): Promise<string> {
    const setting = await this.db.setting.findUnique({ where: { key: `llm.${providerKey}.baseUrl` } })
    return resolveProviderBaseUrl(providerKey, setting?.value ?? undefined)
  }

  private async getModel(providerKey: LlmProviderKey, overrideModel?: string): Promise<string> {
    const normalizeModel = (model: string): string =>
      providerKey === 'opencode' ? (getCatalogModel('opencode', model)?.id ?? model) : model
    const trimmedOverrideModel = overrideModel?.trim()
    if (trimmedOverrideModel) return normalizeModel(trimmedOverrideModel)
    const setting = await this.db.setting.findUnique({ where: { key: `llm.${providerKey}.model` } })
    const savedModel = setting?.value?.trim()
    if (savedModel) return normalizeModel(savedModel)

    if (providerKey === 'opencode' && this.localAiProvider?.isReady('opencode') === true) {
      try {
        const models = await this.localAiProvider.listModels('opencode')
        const freeModel = models.find((m) => /^opencode\/.+(?:free|pickle)/i.test(m.trim()))
        if (freeModel !== undefined) return freeModel
      } catch (error) {
        log.warn('[agent-llm] Failed to resolve OpenCode free default model:', error)
      }
    }
    return DEFAULT_MODELS[providerKey]
  }

  /**
   * The provider used when a caller does not name one. Runbook actions read
   * this so a provider-less action runs on the same provider as everything else.
   *
   * When the caller has a model, the model identifies the provider first:
   * sending another provider's model to the default (for example
   * claude-sonnet-5 to codex) is always a hard 400 from the CLI.
   */
  async getDefaultProviderKey(model?: string): Promise<LlmProviderKey | null> {
    const defaultProvider = await this.getProvider()
    const normalizedModel = model?.trim().toLowerCase() ?? ''
    if (normalizedModel.length === 0) return defaultProvider

    const matches = getCliProvidersByModelId().get(normalizedModel)
    const catalogMatch = resolveCatalogModel(normalizedModel)
    if (catalogMatch !== undefined) {
      // Keep provider-less legacy CLI actions on a compatible configured CLI
      // provider when one exists, but never route a remote catalog model to a
      // CLI just because that CLI happens to advertise the same ID.
      if (defaultProvider !== null && CLI_PROVIDER_RESOLUTION_ORDER.includes(defaultProvider) && matches && matches.length > 0) {
        return matches[0]
      }
      return catalogMatch.providerKey
    }
    if (matches === undefined) return defaultProvider
    return defaultProvider !== null && matches.includes(defaultProvider) ? defaultProvider : matches[0]
  }

  async chatWithTools(input: ChatWithToolsInput): Promise<ChatResponse> {
    const providerKey = await this.getProvider(input.llm?.providerKey)
    if (providerKey === null) {
      throw new Error(NO_LLM_PROVIDER_CONFIGURED_MESSAGE)
    }
    if (isLocalAiProviderKey(providerKey)) {
      return await this.chatWithLocalAiProvider(input, providerKey)
    }

    const apiKey = await this.getApiKey(providerKey)
    if (!apiKey) {
      throw new Error(`No API key configured for provider: ${providerKey}. Please configure in Settings.`)
    }

    try {
      const [baseUrl, model] = await Promise.all([
        this.getBaseUrl(providerKey),
        this.getModel(providerKey, input.llm?.model),
      ])
      log.info(`[agent-llm] Using provider: ${providerKey}, model: ${model}`)

      if (providerKey === 'gemini') {
        return await this.chatGemini({ ...input, apiKey, baseUrl, model })
      }
      if (providerKey === 'anthropic') {
        return await this.chatAnthropic({ ...input, apiKey, baseUrl, model })
      }
      if (OPENAI_COMPATIBLE_PROVIDERS.has(providerKey)) {
        return await this.chatOpenAiCompatible({ ...input, providerKey, apiKey, baseUrl, model })
      }
      throw new Error('Unsupported provider')
    } catch (error) {
      // A provider can repeat the key that it refused.
      const redactor = new SecureRedactor([{ key: 'api-key', value: apiKey, derivedValues: [encodeURIComponent(apiKey)] }])
      redactError(error, (text) => redactor.redactString(text))
      throw withoutProviderReply(error, providerKey)
    }
  }

  private async chatWithLocalAiProvider(
    input: ChatWithToolsInput,
    providerKey: LocalAiProviderKey,
  ): Promise<ChatResponse> {
    if (this.localAiProvider === undefined) {
      throw new Error('Local AI provider service is not available.')
    }
    const model = await this.getModel(providerKey, input.llm?.model)
    log.info(`[agent-llm] Using CLI provider: ${providerKey}, model: ${model}`)

    const abortController = new AbortController()
    const onAbort = (): void => { abortController.abort() }
    if (input.signal.aborted) abortController.abort()
    else input.signal.addEventListener('abort', onAbort, { once: true })

    const accessLevel: LocalAiAccessLevel = input.accessLevel ?? 'auto-accept-edits'
    const toolProtocol: AgentToolProtocol = input.hostToolContext === undefined ? 'none' : 'mcp'
    logCliEffortEvidence(providerKey, model, input.traitValues)

    try {
      const result = await this.localAiProvider.execute(
        providerKey,
        this.buildLocalAiPrompt(input),
        abortController,
        createLocalAiDeltaHandler(input.onDelta),
        undefined,
        model,
        accessLevel,
        input.traitValues,
        input.hostToolContext,
        this.buildLocalAiSystemPrompt(input),
      )
      if (result.tokenUsage !== undefined) {
        input.onDelta?.({ type: 'token_usage', tokenUsage: result.tokenUsage })
      }
      return { content: result.output, toolCalls: [], toolProtocol, tokenUsage: result.tokenUsage, error: result.error }
    } finally {
      input.signal.removeEventListener('abort', onAbort)
    }
  }

  private buildLocalAiPrompt(input: ChatWithToolsInput): string {
    // Each turn runs as a fresh CLI subprocess. The full BitSentry transcript is
    // replayed explicitly so CLI-native session state cannot leak across runs.
    // MCP executes host tools inside the current subprocess, so historical tool
    // transcripts are deliberately excluded from this text-only replay.
    return input.messages
      .filter((message) => message.role === 'user' || message.role === 'assistant')
      .map((message) => `[${message.role}]: ${normalizeTextContent(message.content)}`)
      .join('\n')
  }

  private buildLocalAiSystemPrompt(input: ChatWithToolsInput): string | undefined {
    const systemPrompt = input.messages
      .filter((message) => message.role === 'system')
      .map((message) => normalizeTextContent(message.content).trim())
      .filter((message) => message.length > 0)
      .join('\n\n')
    return systemPrompt.length > 0 ? systemPrompt : undefined
  }

  private async chatOpenAiCompatible(input: ChatWithToolsInput & {
    providerKey: LlmProviderKey
    apiKey: string
    baseUrl: string
    model: string
  }): Promise<ChatResponse> {
    const { messages, tools, signal, onDelta, apiKey, baseUrl, model } = input
    const effort = typeof input.traitValues?.effort === 'string' ? input.traitValues.effort : undefined
    const isOpenAi = input.providerKey === 'openai'
    const isGpt56OrLater = isOpenAi && OPENAI_GPT56_OR_LATER_PATTERN.test(model.trim())
    if (isGpt56OrLater && (tools?.length ?? 0) > 0) {
      return await this.chatOpenAiResponses({ ...input, reasoningEffort: getCatalogEffort(model, effort) })
    }
    const reasoningParams = getOpenAiReasoningParams(input.providerKey, model, input.llm?.thinkingEnabled, effort)
    const headers = new Headers({
      'Authorization': `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    })
    if (input.providerKey === 'openrouter') {
      headers.set('HTTP-Referer', 'https://desktop.bitsentry.ai')
      headers.set('X-Title', 'BitSentry Desktop')
    }

    const isReasoningModel = isGpt56OrLater || OPENAI_GPT5_PATTERN.test(model.trim()) || OPENAI_O_FAMILY_PATTERN.test(model.trim())
    const requestBody = {
      model,
      stream: true,
      stream_options: { include_usage: true },
      messages: messages.map((m) => ({
        role: m.role,
        content: toOpenAiMessageContent(m.content),
        tool_call_id: m.toolCallId,
        tool_calls: m.toolCalls?.map((tc) => ({
          id: tc.id,
          type: 'function' as const,
          function: { name: tc.name, arguments: JSON.stringify(tc.args) },
        })),
      })),
      tools: tools?.map((tool) => ({
        type: 'function' as const,
        function: { name: tool.name, description: tool.description, parameters: tool.inputSchema },
      })),
      ...(isOpenAi && isReasoningModel ? {} : { temperature: 0.2 }),
      ...(isOpenAi ? { max_completion_tokens: isGpt56OrLater ? OPENAI_REASONING_OUTPUT_LIMIT : 4096 } : { max_tokens: 4096 }),
      ...reasoningParams,
    }
    const url = `${baseUrl}/chat/completions`
    const response = await postProviderJson({
      url,
      headers,
      requestBody,
      signal,
      providerLabel: 'LLM',
      provider: input.providerKey,
      model,
      endpoint: getRequestEndpoint(url),
    })

    if (response.body !== null && (response.headers.get('content-type')?.includes('text/event-stream') ?? false)) {
      return this.readOpenAiStreamingResponse(response.body, onDelta, input.providerKey, model)
    }
    return this.readOpenAiCompletionResponse(response, input.providerKey, model)
  }

  private async chatOpenAiResponses(input: ChatWithToolsInput & {
    providerKey: LlmProviderKey
    apiKey: string
    baseUrl: string
    model: string
    reasoningEffort: string
  }): Promise<ChatResponse> {
    const { messages, tools, signal, apiKey, baseUrl, model, reasoningEffort } = input
    const endpoint = getRequestEndpoint(`${baseUrl}/responses`)
    const requestBody = {
      model,
      stream: false,
      input: toOpenAiResponsesInput(messages),
      tools: tools?.map((tool) => ({
        type: 'function' as const,
        name: tool.name,
        description: tool.description,
        parameters: tool.inputSchema,
        // Preserve optional fields; Responses otherwise attempts strict normalization.
        // Tool handlers validate arguments before executing them.
        strict: false,
      })),
      reasoning: { effort: reasoningEffort },
      max_output_tokens: OPENAI_REASONING_OUTPUT_LIMIT,
    }
    const response = await postProviderJson({
      url: `${baseUrl}/responses`,
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      requestBody,
      signal,
      providerLabel: 'LLM',
      provider: input.providerKey,
      model,
      endpoint,
    })

    return this.readOpenAiResponsesResponse(response, input.providerKey, model)
  }

  private async readOpenAiStreamingResponse(
    body: ReadableStream<Uint8Array>,
    onDelta: OnDelta | undefined,
    providerKey: LlmProviderKey,
    model: string,
  ): Promise<ChatResponse> {
    const state: OpenAiStreamingState = {
      content: '',
      tokenUsage: undefined,
      toolCallsByIndex: new Map(),
    }
    for await (const event of iterateSseEvents(body)) {
      if (event.data === '[DONE]') {
        state.finishReason ??= 'stop'
        break
      }
      this.applyOpenAiStreamEvent(event, state, onDelta, providerKey, model)
    }
    return {
      content: state.content,
      toolCalls: this.buildOpenAiStreamingToolCalls(state.toolCallsByIndex),
      toolProtocol: 'native_function_calling',
      tokenUsage: state.tokenUsage,
      error: answerCutError(state.finishReason ?? 'incomplete'),
    }
  }

  private applyOpenAiStreamEvent(
    event: SseEvent,
    state: OpenAiStreamingState,
    onDelta: OnDelta | undefined,
    providerKey: LlmProviderKey,
    model: string,
  ): void {
    let chunk: OpenAiStreamingChunk
    try {
      chunk = JSON.parse(event.data) as OpenAiStreamingChunk
    } catch {
      return
    }
    const usage = chunk.usage
    if (usage?.prompt_tokens != null) {
      state.tokenUsage = toTokenUsage(
        providerKey,
        model,
        usage.prompt_tokens,
        usage.completion_tokens,
      )
    }
    if (chunk.error != null) state.finishReason = 'error'
    for (const choice of chunk.choices ?? []) {
      state.finishReason = choice.finish_reason ?? state.finishReason
      this.applyOpenAiStreamDelta(choice.delta, state, onDelta)
    }
  }

  private applyOpenAiStreamDelta(
    delta: OpenAiStreamingDelta | undefined,
    state: { content: string; toolCallsByIndex: Map<number, OpenAiStreamingToolCallFragment> },
    onDelta: OnDelta | undefined,
  ): void {
    const deltaContent = delta?.content
    if (deltaContent !== undefined && deltaContent !== null && deltaContent.length > 0) {
      state.content += deltaContent
      onDelta?.({ type: 'text', text: deltaContent })
    }
    for (const partialToolCall of delta?.tool_calls ?? []) {
      const index = partialToolCall.index ?? 0
      const existing = state.toolCallsByIndex.get(index) ?? { argumentsText: '' }
      if (partialToolCall.id !== undefined && partialToolCall.id.length > 0) existing.id = partialToolCall.id
      if (partialToolCall.function?.name !== undefined && partialToolCall.function.name.length > 0) existing.name = partialToolCall.function.name
      if (partialToolCall.function?.arguments !== undefined && partialToolCall.function.arguments.length > 0) existing.argumentsText += partialToolCall.function.arguments
      state.toolCallsByIndex.set(index, existing)
    }
  }

  private buildOpenAiStreamingToolCalls(toolCallsByIndex: Map<number, OpenAiStreamingToolCallFragment>): ToolCall[] {
    return [...toolCallsByIndex.entries()]
      .sort(([leftIndex], [rightIndex]) => leftIndex - rightIndex)
      .flatMap(([index, toolCall]) => {
        if (toolCall.name === undefined || toolCall.name.length === 0) return []
        const parsed = createNativeToolCall({
          id: toolCall.id ?? `openai_${String(Date.now())}_${String(index)}`,
          name: toolCall.name,
          args: parseJsonObject(toolCall.argumentsText, `OpenAI tool arguments for ${toolCall.name}`),
        }, 'OpenAI')
        return parsed === null ? [] : [parsed]
      })
  }

  private async readOpenAiCompletionResponse(
    response: Response,
    providerKey: LlmProviderKey,
    model: string,
  ): Promise<ChatResponse> {
    const data = await response.json() as OpenAiCompletionPayload

    const message = data.choices?.[0]?.message
    if (message === undefined) {
      throw new Error('LLM returned empty response')
    }

    const toolCalls = message.tool_calls
      ?.map((toolCall) => createNativeToolCall({
        id: toolCall.id,
        name: toolCall.function.name,
        args: parseJsonObject(
          toolCall.function.arguments,
          `OpenAI tool arguments for ${toolCall.function.name}`,
        ),
      }, 'OpenAI'))
      .filter((toolCall): toolCall is ToolCall => toolCall !== null)

    const usage = data.usage
    return {
      content: message.content ?? '',
      toolCalls,
      toolProtocol: 'native_function_calling',
      tokenUsage: toTokenUsage(providerKey, model, usage?.prompt_tokens, usage?.completion_tokens),
      error: answerCutError(data.choices?.[0]?.finish_reason),
    }
  }

  private async readOpenAiResponsesResponse(
    response: Response,
    providerKey: LlmProviderKey,
    model: string,
  ): Promise<ChatResponse> {
    const data = await response.json() as OpenAiResponsesPayload
    const output = data.output ?? []
    const toolCalls = output
      .filter((item) => item.type === 'function_call' && item.name !== undefined)
      .map((item, index) => createNativeToolCall({
        id: item.call_id ?? item.id ?? `openai_response_${String(index)}`,
        name: item.name,
        args: parseJsonObject(item.arguments ?? '', `OpenAI Responses tool arguments for ${item.name}`),
      }, 'OpenAI Responses'))
      .filter((toolCall): toolCall is ToolCall => toolCall !== null)

    const outputText = data.output_text ?? output
      .flatMap((item) => (item.type === 'message' ? item.content ?? [] : []))
      .filter((item) => item.type === 'output_text')
      .map((item) => item.text ?? '')
      .join('')

    return {
      content: outputText,
      toolCalls,
      toolProtocol: 'native_function_calling',
      tokenUsage: toTokenUsage(providerKey, model, data.usage?.input_tokens, data.usage?.output_tokens),
      error: answerCutError(data.status),
    }
  }

  /**
   * Anthropic chat (Claude).
   */

  private async chatAnthropic(input: ChatWithToolsInput & {
    apiKey: string
    baseUrl: string
    model: string
  }): Promise<ChatResponse> {
    const { messages, tools, signal, apiKey, baseUrl, model } = input

    // Anthropic uses a different message format
    // Filter out system messages and tool result messages
    const systemMessages = messages.filter(m => m.role === 'system')
    const chatMessages = messages.filter(m => m.role !== 'system')

    const systemText = systemMessages.map(m => normalizeTextContent(m.content)).join('\n\n')
    let system: string | undefined
    if (systemText.length > 0) {
      system = systemText
    }

    // Convert tools to Anthropic format
    const anthropicTools = tools?.map(tool => ({
      name: tool.name,
      description: tool.description,
      input_schema: tool.inputSchema,
    }))

    const endpoint = getRequestEndpoint(`${baseUrl}/v1/messages`)
    const requestBody = {
      model,
      system,
      messages: chatMessages.map(m => {
        if (m.role === 'tool') {
          return {
            role: 'user' as const,
            content: [{
              type: 'tool_result' as const,
              tool_use_id: getRequiredToolCallId(m, 'Anthropic'),
              content: normalizeTextContent(m.content),
            }],
          }
        }
        if (m.toolCalls !== undefined && m.toolCalls.length > 0) {
          const text = normalizeTextContent(m.content)
          return {
            role: m.role,
            content: [
              ...(text.length > 0 ? [{ type: 'text', text }] : []),
              ...m.toolCalls.map(tc => ({
                type: 'tool_use' as const,
                id: tc.id,
                name: tc.name,
                input: tc.args,
              })),
            ],
          }
        }
        return {
          role: m.role,
          content: toAnthropicContent(m.content),
        }
      }),
      tools: anthropicTools,
      max_tokens: 4096,
      ...getAnthropicThinkingConfig(
        model,
        input.llm?.thinkingEnabled,
        typeof input.traitValues?.effort === 'string' ? input.traitValues.effort : undefined,
      ),
    }
    const response = await postProviderJson({
      url: `${baseUrl}/v1/messages`,
      headers: {
        'x-api-key': apiKey,
        'Content-Type': 'application/json',
        'anthropic-version': '2023-06-01',
      },
      requestBody,
      signal,
      providerLabel: 'Anthropic',
      provider: 'anthropic',
      model,
      endpoint,
    })

    const data = await response.json() as {
      content?: Array<{
        type: 'text' | 'tool_use'
        text?: string
        id?: string
        name?: string
        input?: JsonObject
      }>
      stop_reason?: string | null
      usage?: { input_tokens?: number; output_tokens?: number }
    }

    if (data.content === undefined) {
      throw new Error('Anthropic returned empty response')
    }

    let content = ''
    const toolCalls: ToolCall[] = []

    for (const block of data.content) {
      if (block.type === 'text') {
        content += block.text ?? ''
        continue
      }

      if (block.id !== undefined && block.name !== undefined) {
        const toolCall = createNativeToolCall({
          id: block.id,
          name: block.name,
          args: block.input ?? {},
        }, 'Anthropic')
        if (toolCall !== null) toolCalls.push(toolCall)
      }
    }

    const usage = data.usage
    return {
      content,
      toolCalls,
      toolProtocol: 'native_function_calling',
      tokenUsage: toTokenUsage('anthropic', model, usage?.input_tokens, usage?.output_tokens),
      error: answerCutError(data.stop_reason),
    }
  }

  /**
   * Gemini chat.
   */

  private async chatGemini(input: ChatWithToolsInput & {
    apiKey: string
    baseUrl: string
    model: string
  }): Promise<ChatResponse> {
    const { messages, tools, signal, apiKey, baseUrl, model } = input

    // Convert messages to Gemini format
    const systemInstruction = normalizeTextContent(messages.find(m => m.role === 'system')?.content ?? '')

    const contents = messages
      .filter(m => m.role !== 'system')
      .map(m => {
        if (m.role === 'tool') {
          return {
            role: 'user' as const,
            parts: [{
              functionResponse: {
                name: getRequiredToolCallId(m, 'Gemini'),
                response: { result: normalizeTextContent(m.content) },
              },
            }],
          }
        }
        if (m.toolCalls !== undefined && m.toolCalls.length > 0) {
          const text = normalizeTextContent(m.content)
          const parts: Array<JsonObject> = []
          if (text.length > 0) {
            parts.push({ text })
          }
          parts.push(...m.toolCalls.map((tc): JsonObject => {
            const functionCall = {
              name: tc.name,
              args: tc.args as JsonObject,
            }
            if (tc.thoughtSignature === undefined) return { functionCall }
            return { functionCall, thoughtSignature: tc.thoughtSignature }
          }))
          return {
            role: 'model' as const,
            parts,
          }
        }
        return {
          role: m.role === 'assistant' ? 'model' : 'user',
          parts: toGeminiParts(m.content),
        }
      })

    const functionDeclarations = tools?.map((tool) => ({
      name: tool.name,
      description: tool.description,
      parameters: toCachedGeminiSchema(tool.inputSchema),
    }))

    const endpoint = `/v1beta/models/${model}:generateContent`
    const requestBody = {
      systemInstruction: systemInstruction.length === 0 ? undefined : { parts: [{ text: systemInstruction }] },
      contents,
      tools: functionDeclarations === undefined ? undefined : [{ functionDeclarations }],
      generationConfig: getGeminiGenerationConfig(
        model,
        input.llm?.thinkingEnabled,
        input.traitValues,
      ),
    }
    const response = await postProviderJson({
      url: `${baseUrl}${endpoint}`,
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      requestBody,
      signal,
      providerLabel: 'Gemini',
      provider: 'gemini',
      model,
      endpoint,
    })

    const data = await response.json() as {
      candidates?: Array<{
        finishReason?: string
        content?: {
          parts?: Array<{
            text?: string
            thoughtSignature?: string
            functionCall?: { name: string; args: JsonObject }
          }>
        }
      }>
      promptFeedback?: { blockReason?: string }
      usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number }
    }

    const parts = data.candidates?.[0]?.content?.parts ?? []
    let content = ''
    const toolCalls: ToolCall[] = []

    for (const part of parts) {
      if (part.text !== undefined && part.text.length > 0) content += part.text
      if (part.functionCall !== undefined) {
        const toolCall = createNativeToolCall({
          id: `gemini_${String(Date.now())}_${String(toolCalls.length)}`,
          name: part.functionCall.name,
          args: part.functionCall.args,
          thoughtSignature: part.thoughtSignature,
        }, 'Gemini')
        if (toolCall !== null) toolCalls.push(toolCall)
      }
    }

    const meta = data.usageMetadata
    const finishReason = data.candidates?.[0]?.finishReason ?? data.promptFeedback?.blockReason
    return {
      content,
      toolCalls,
      toolProtocol: 'native_function_calling',
      tokenUsage: toTokenUsage('gemini', model, meta?.promptTokenCount, meta?.candidatesTokenCount),
      // Gemini has many reasons for a cut and only one for a complete answer.
      error: (finishReason ?? 'STOP') === 'STOP' ? undefined : finishReason,
    }
  }
}
