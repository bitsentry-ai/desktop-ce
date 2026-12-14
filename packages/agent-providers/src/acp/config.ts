import { asRecord, asString, type JsonObject, type McpServerConfig } from '../types.js'
import type {
  AcpAgentCapabilities,
  AcpConfigOption,
  AcpConfigOptionChoice,
} from './types.js'

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function parseOptionChoice(raw: unknown): AcpConfigOptionChoice | null {
  if (typeof raw === 'string') {
    return raw.length > 0 ? { value: raw } : null
  }
  const record = asRecord(raw)
  if (record === undefined) return null
  const value = asString(record.value) ?? asString(record.id) ?? asString(record.modelId)
  if (value === undefined) return null
  return {
    value,
    name: asString(record.name) ?? asString(record.label),
    description: asString(record.description),
  }
}

function flattenConfigChoices(rawOptions: unknown): AcpConfigOptionChoice[] {
  const choices: AcpConfigOptionChoice[] = []
  const seen = new Set<string>()
  const add = (entry: unknown): void => {
    const parsed = parseOptionChoice(entry)
    if (parsed !== null && !seen.has(parsed.value)) {
      seen.add(parsed.value)
      choices.push(parsed)
    }
  }
  for (const entry of asArray(rawOptions)) {
    const record = asRecord(entry)
    if (record !== undefined && Array.isArray(record.options)) {
      for (const nested of record.options) add(nested)
    } else {
      add(entry)
    }
  }
  return choices
}

export function parseAcpConfigOptions(rawConfigOptions: unknown): AcpConfigOption[] {
  const result: AcpConfigOption[] = []
  for (const entry of asArray(rawConfigOptions)) {
    const record = asRecord(entry)
    const id = asString(record?.id)
    if (record === undefined || id === undefined) continue

    const type: 'select' | 'boolean' = asString(record.type) === 'boolean' ? 'boolean' : 'select'
    const rawCurrentValue = record.currentValue
    let currentValue: string | boolean | undefined
    if (typeof rawCurrentValue === 'string' || typeof rawCurrentValue === 'boolean') {
      currentValue = rawCurrentValue
    }

    result.push({
      id,
      type,
      name: asString(record.name),
      description: asString(record.description),
      category: asString(record.category),
      currentValue,
      options: type === 'select' ? flattenConfigChoices(record.options) : undefined,
    })
  }
  return result
}

export function findAcpConfigOption(
  options: readonly AcpConfigOption[],
  spec: {
    categories: readonly string[]
    idPattern?: RegExp
    namePattern?: RegExp
  },
): AcpConfigOption | undefined {
  const normalizedCategories = new Set(spec.categories.map((cat) => cat.toLowerCase()))
  const byCategory = options.find(
    (option) => option.category !== undefined && normalizedCategories.has(option.category.toLowerCase()),
  )
  if (byCategory !== undefined) return byCategory

  if (spec.idPattern !== undefined) {
    const byId = options.find((option) => spec.idPattern?.test(option.id))
    if (byId !== undefined) return byId
  }

  if (spec.namePattern !== undefined) {
    return options.find((option) => option.name !== undefined && spec.namePattern?.test(option.name))
  }

  return undefined
}

export function findAcpModelConfigOption(
  options: readonly AcpConfigOption[],
): AcpConfigOption | undefined {
  return findAcpConfigOption(options, {
    categories: ['model'],
    idPattern: /^model$/i,
    namePattern: /\bmodel\b/i,
  })
}

export function resolveAcpSelectValue(
  option: AcpConfigOption,
  requested: string,
): string | undefined {
  if (option.type !== 'select') return undefined
  const choices = option.options ?? []
  if (choices.length === 0) return requested
  const exact = choices.find((choice) => choice.value === requested)
  if (exact !== undefined) return exact.value
  const lower = requested.toLowerCase()
  const caseInsensitive = choices.find((choice) => choice.value.toLowerCase() === lower)
  if (caseInsensitive !== undefined) return caseInsensitive.value
  return choices.find((choice) => choice.name?.toLowerCase() === lower)?.value
}

export function findAcpEffortConfigOption(
  options: readonly AcpConfigOption[],
  requestedValue?: string,
): AcpConfigOption | undefined {
  const selectOptions = options.filter((option) => option.type === 'select')
  let candidates = selectOptions
  if (requestedValue !== undefined) {
    candidates = selectOptions.filter((option) => resolveAcpSelectValue(option, requestedValue) !== undefined)
  }

  return findAcpConfigOption(candidates, {
    categories: ['thought_level', 'reasoning', 'effort'],
    idPattern: /^(thought_level|reasoning|effort|reasoning_effort)$/i,
    namePattern: /reasoning|effort|thinking/i,
  })
}

export function extractAcpModelIds(sessionResult: unknown): string[] {
  const record = asRecord(sessionResult)
  if (record === undefined) return []

  const ids = new Set<string>()
  const addId = (value: unknown): void => {
    const id = asString(value)?.trim()
    if (id !== undefined && id.length > 0) ids.add(id)
  }

  const models = asRecord(record.models)
  for (const entry of asArray(models?.availableModels)) {
    const item = asRecord(entry)
    addId(item?.modelId ?? item?.id ?? entry)
  }
  addId(models?.currentModelId)

  const modelOption = findAcpModelConfigOption(parseAcpConfigOptions(record.configOptions))
  if (modelOption !== undefined) {
    for (const choice of modelOption.options ?? []) addId(choice.value)
    if (typeof modelOption.currentValue === 'string') addId(modelOption.currentValue)
  }

  return [...ids]
}

export function formatAcpMcpServers(
  servers: readonly McpServerConfig[],
  capabilities?: AcpAgentCapabilities['mcpCapabilities'],
): JsonObject[] {
  const formatted: JsonObject[] = []

  for (const server of servers) {
    switch (server.type) {
      case 'http':
      case 'sse': {
        const supported =
          server.type === 'http' ? capabilities?.http === true : capabilities?.sse === true
        if (capabilities !== undefined && !supported) break
        formatted.push({
          type: server.type,
          name: server.name,
          url: server.url,
          headers: Object.entries(server.headers ?? {}).map(([name, value]) => ({ name, value })),
        })
        break
      }
      case 'acp': {
        if (capabilities !== undefined && capabilities.acp !== true) break
        formatted.push({ type: 'acp', name: server.name, serverId: server.serverId })
        break
      }
      case 'stdio':
      case undefined: {
        formatted.push({
          name: server.name,
          command: server.command,
          args: server.args ?? [],
          env: Object.entries(server.env ?? {}).map(([name, value]) => ({ name, value })),
        })
        break
      }
    }
  }

  return formatted
}
