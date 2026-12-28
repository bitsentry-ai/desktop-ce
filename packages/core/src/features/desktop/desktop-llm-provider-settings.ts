export const DESKTOP_LOCAL_AI_PROVIDER_KEYS = [
  'claude_code',
  'codex',
  'opencode',
  'antigravity',
] as const

export type DesktopLocalAiProviderKey =
  (typeof DESKTOP_LOCAL_AI_PROVIDER_KEYS)[number]

export interface DesktopProviderRecord {
  hasApiKey: boolean
  baseUrl: string
  model: string
  availableModels: string[]
  isSelectable: boolean
  isPrimary: boolean
}

interface DesktopLocalProviderSettings {
  enabled: boolean
}

export interface DesktopLocalAiProviderPort {
  getSettings(): {
    claudeCode: DesktopLocalProviderSettings
    codex: DesktopLocalProviderSettings
    opencode: DesktopLocalProviderSettings
    antigravity: DesktopLocalProviderSettings
  }
  isReady(providerKey: DesktopLocalAiProviderKey): boolean
  listModels(providerKey: DesktopLocalAiProviderKey): Promise<string[]>
}

export interface BuildDesktopLocalProviderRecordsOptions {
  localAiProvider: DesktopLocalAiProviderPort | null
  primaryProviderKey: string
  readModelSetting: (providerKey: DesktopLocalAiProviderKey) => Promise<string>
  normalizeModel: (
    providerKey: DesktopLocalAiProviderKey,
    model: string,
  ) => string
  /** Last successful discovery snapshot, used only when live discovery is empty. */
  readAvailableModels: (
    providerKey: DesktopLocalAiProviderKey,
  ) => Promise<string[]>
  resolveAvailableModels: (
    providerKey: DesktopLocalAiProviderKey,
    isReady: boolean,
    provider: DesktopLocalAiProviderPort,
  ) => Promise<string[]>
}

export interface SaveDesktopProviderSettingsConfig {
  baseUrl?: string
  model?: string
  availableModels?: string[]
  isSelectable?: boolean
  isPrimary?: boolean
}

export interface SaveDesktopProviderSettingsOptions {
  providerKey: string
  config: SaveDesktopProviderSettingsConfig
  upsertSetting: (
    key: string,
    value: string,
    type?: string,
    description?: string,
  ) => Promise<void>
  includeBaseUrl?: boolean
}

const LOCAL_PROVIDER_SETTINGS_KEYS = {
  claude_code: 'claudeCode',
  codex: 'codex',
  opencode: 'opencode',
  antigravity: 'antigravity',
} as const satisfies Record<DesktopLocalAiProviderKey, string>

export function isDesktopLocalAiProviderKey(
  providerKey: string,
): providerKey is DesktopLocalAiProviderKey {
  return DESKTOP_LOCAL_AI_PROVIDER_KEYS.includes(
    providerKey as DesktopLocalAiProviderKey,
  )
}

export function getDesktopLocalPrimaryProviderKey(
  rawPrimary: string,
): DesktopLocalAiProviderKey {
  if (isDesktopLocalAiProviderKey(rawPrimary)) {
    return rawPrimary
  }

  return 'codex'
}

export async function buildDesktopLocalProviderRecords(
  options: BuildDesktopLocalProviderRecordsOptions,
): Promise<Record<string, DesktopProviderRecord>> {
  const { localAiProvider } = options
  if (localAiProvider === null) {
    return {}
  }

  const result: Record<string, DesktopProviderRecord> = {}
  const settings = localAiProvider.getSettings()

  for (const key of DESKTOP_LOCAL_AI_PROVIDER_KEYS) {
    if (!settings[LOCAL_PROVIDER_SETTINGS_KEYS[key]].enabled) continue

    const isReady = localAiProvider.isReady(key)
    let models: string[]
    try {
      models = await options.resolveAvailableModels(
        key,
        isReady,
        localAiProvider,
      )
    } catch {
      // Provider discovery is best-effort for the provider summary. Explicit
      // model-sync calls still use listModels directly and surface failures.
      models = []
    }
    if (isReady && models.length === 0) {
      models = await options.readAvailableModels(key)
    }

    const rawModel = await options.readModelSetting(key)
    result[key] = {
      hasApiKey: isReady,
      baseUrl: '',
      model: options.normalizeModel(key, rawModel),
      availableModels: models,
      isSelectable: isReady,
      isPrimary: options.primaryProviderKey === key,
    }
  }

  return result
}

export async function saveDesktopProviderSettings(
  options: SaveDesktopProviderSettingsOptions,
): Promise<void> {
  const { providerKey, config, upsertSetting, includeBaseUrl = false } = options

  if (includeBaseUrl && config.baseUrl !== undefined) {
    await upsertSetting(`llm.${providerKey}.baseUrl`, config.baseUrl)
  }
  if (config.model !== undefined) {
    await upsertSetting(`llm.${providerKey}.model`, config.model)
  }
  if (config.availableModels !== undefined) {
    await upsertSetting(
      `llm.${providerKey}.availableModels`,
      JSON.stringify(config.availableModels),
    )
  }
  if (config.isSelectable !== undefined) {
    await upsertSetting(
      `llm.${providerKey}.isSelectable`,
      String(config.isSelectable),
      'boolean',
    )
  }
  if (config.isPrimary === true) {
    await upsertSetting('llm.provider', providerKey)
  }
}
