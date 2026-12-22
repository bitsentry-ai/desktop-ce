import type { JsonObject } from "@bitsentry-ce/core/shared/json";
import { SecureRedactor } from "@bitsentry-ce/core/features/runbooks/shared";
import { resolveProviderBaseUrl } from '@bitsentry-ce/coding-agents/agent-llm-adapter.service'

const PROVIDER_NAMES = {
  groq: 'Groq',
  kilocode: 'Kilo Code',
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  gemini: 'Gemini',
  openrouter: 'OpenRouter',
}

type DesktopManagedLlmProviderKey = keyof typeof PROVIDER_NAMES

interface DesktopManagedLlmListModelsResult {
  providerKey: DesktopManagedLlmProviderKey
  models: string[]
  count: number
  fetchedAt: string
}

function readRecord(value: unknown): JsonObject | null {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      return value as JsonObject;
    }
    return null;
}

function readString(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function readArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function dedupeModels(models: string[]): string[] {
  return Array.from(new Set(models.map((model) => model.trim()).filter(Boolean)))
    .sort((left, right) => left.localeCompare(right))
}

function normalizeProviderKey(value: string): DesktopManagedLlmProviderKey | null {
  const normalized = value.trim().toLowerCase()
  if (normalized === 'grok') return 'groq'
  return Object.hasOwn(PROVIDER_NAMES, normalized) ? normalized as DesktopManagedLlmProviderKey : null
}

function readErrorMessage(rawBody: string, fallback: string): string {
  if (rawBody.length === 0) return fallback
  try {
    const payload = readRecord(JSON.parse(rawBody))
    const error = readRecord(payload?.error)
    return readString(error?.message) || readString(payload?.message) || fallback
  } catch {
    return fallback
  }
}

async function fetchJson(
  url: string,
  headers: Record<string, string>,
  providerName: string,
): Promise<JsonObject> {
  const response = await fetch(url, {
    headers,
    signal: AbortSignal.timeout(20_000),
  })
  const rawBody = await response.text().catch(() => '')
  if (!response.ok) throw new Error(readErrorMessage(rawBody, `Failed to load ${providerName} models`))
  if (rawBody.length === 0) return {}
  try {
    return readRecord(JSON.parse(rawBody)) ?? {}
  } catch {
    throw new Error('Provider returned invalid JSON')
  }
}

async function listGeminiModels(baseUrl: string, apiKey: string): Promise<string[]> {
  const models: string[] = []
  let nextPageToken = ''
  let attempts = 0

  while (attempts < 20) {
    attempts += 1
    const query = new URLSearchParams({ pageSize: '1000' })
    if (nextPageToken.length > 0) query.set('pageToken', nextPageToken)
    const payload = await fetchJson(
      `${baseUrl}/v1beta/models?${query.toString()}`,
      { 'x-goog-api-key': apiKey },
      PROVIDER_NAMES.gemini,
    )
    for (const entry of readArray(payload.models)) {
      const model = readRecord(entry)
      const methods = readArray(model?.supportedGenerationMethods).map(readString)
      if (!methods.includes('generateContent') && !methods.includes('streamGenerateContent')) continue
      const name = readString(model?.name)
      if (name.length > 0) models.push(name.replace(/^models\//, ''))
    }
    nextPageToken = readString(payload.nextPageToken)
    if (nextPageToken.length === 0) break
  }

  return models
}

async function listAnthropicModels(baseUrl: string, apiKey: string): Promise<string[]> {
  const models: string[] = []
  let afterId = ''
  let attempts = 0

  while (attempts < 20) {
    attempts += 1
    const query = new URLSearchParams({ limit: '1000' })
    if (afterId.length > 0) query.set('after_id', afterId)
    const payload = await fetchJson(
      `${baseUrl}/v1/models?${query.toString()}`,
      { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
      PROVIDER_NAMES.anthropic,
    )
    for (const entry of readArray(payload.data)) {
      const modelId = readString(readRecord(entry)?.id)
      if (modelId.length > 0) models.push(modelId)
    }
    const lastId = readString(payload.last_id)
    if (payload.has_more !== true || lastId.length === 0 || readArray(payload.data).length === 0) break
    afterId = lastId
  }

  return models
}

async function loadProviderModels(
  providerKey: DesktopManagedLlmProviderKey,
  baseUrl: string,
  apiKey: string,
): Promise<string[]> {
  if (providerKey === 'gemini') return listGeminiModels(baseUrl, apiKey)
  if (providerKey === 'anthropic') return listAnthropicModels(baseUrl, apiKey)

  const headers: Record<string, string> = {}
  if (apiKey.length > 0) {
    headers.Authorization = `Bearer ${apiKey}`
    if (providerKey === 'openrouter') {
      headers['HTTP-Referer'] = 'https://desktop.bitsentry.ai'
      headers['X-Title'] = 'BitSentry Desktop'
    }
  }
  const payload = await fetchJson(`${baseUrl}/models`, headers, PROVIDER_NAMES[providerKey])
  return readArray(payload.data).map((entry) => readString(readRecord(entry)?.id))
}

async function listDesktopManagedModels(
  rawProviderKey: string,
  apiKey: string,
  baseUrl: string,
): Promise<DesktopManagedLlmListModelsResult> {
  const providerKey = normalizeProviderKey(rawProviderKey)
  if (providerKey === null) throw new Error(`Unknown provider: ${rawProviderKey}`)

  if (apiKey.length === 0 && providerKey !== 'kilocode' && providerKey !== 'openrouter') {
    throw new Error(`${PROVIDER_NAMES[providerKey]} API key is required`)
  }
  const models = dedupeModels(
    await loadProviderModels(providerKey, resolveProviderBaseUrl(providerKey, baseUrl), apiKey)
      .catch((error: unknown) => {
        // A provider can repeat the key that it refused.
        const redactor = new SecureRedactor([{ key: 'api-key', value: apiKey, derivedValues: [encodeURIComponent(apiKey)] }])
        throw new Error(redactor.redactString(error instanceof Error ? error.message : String(error)))
      }),
  )
  return { providerKey, models, count: models.length, fetchedAt: new Date().toISOString() }
}

export interface DesktopManagedLlmIpcMain {
  handle(channel: string, listener: (...args: unknown[]) => Promise<DesktopManagedLlmListModelsResult>): void
}

export function registerDesktopManagedLlmModelHandler(ipcMain: DesktopManagedLlmIpcMain): void {
  ipcMain.handle(
    'bitsentry:llm:listModels',
    async (_event, rawProviderKey: unknown, config: unknown = {}) => {
      if (typeof rawProviderKey !== 'string') {
        throw new Error('Provider key is required')
      }
      const input = readRecord(config)
      return listDesktopManagedModels(rawProviderKey, readString(input?.apiKey).trim(), readString(input?.baseUrl).trim())
    },
  )
}
