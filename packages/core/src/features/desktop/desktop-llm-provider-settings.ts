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

const LOCAL_PROVIDER_SETTINGS = [
  {
    key: 'claude_code',
    isEnabled: (
      settings: ReturnType<DesktopLocalAiProviderPort['getSettings']>,
    ): boolean => settings.claudeCode.enabled,
  },
  {
    key: 'codex',
    isEnabled: (
      settings: ReturnType<DesktopLocalAiProviderPort['getSettings']>,
    ): boolean => settings.codex.enabled,
  },
  {
    key: 'opencode',
    isEnabled: (
      settings: ReturnType<DesktopLocalAiProviderPort['getSettings']>,
    ): boolean => settings.opencode.enabled,
  },
  {
    key: 'antigravity',
    isEnabled: (
      settings: ReturnType<DesktopLocalAiProviderPort['getSettings']>,
    ): boolean => settings.antigravity.enabled,
  },
] as const satisfies ReadonlyArray<{
  key: DesktopLocalAiProviderKey
  isEnabled: (
    settings: ReturnType<DesktopLocalAiProviderPort['getSettings']>,
  ) => boolean
}>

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

  for (const providerMeta of LOCAL_PROVIDER_SETTINGS) {
    if (!providerMeta.isEnabled(settings)) continue

    const isReady = localAiProvider.isReady(providerMeta.key)
    let models: string[]
    try {
      models = await options.resolveAvailableModels(
        providerMeta.key,
        isReady,
        localAiProvider,
      )
    } catch {
      // Provider discovery is best-effort for the provider summary. Explicit
      // model-sync calls still use listModels directly and surface failures.
      models = []
    }
    if (isReady && models.length === 0) {
      models = await options.readAvailableModels(providerMeta.key)
    }

    const rawModel = await options.readModelSetting(providerMeta.key)
    result[providerMeta.key] = {
      hasApiKey: isReady,
      baseUrl: '',
      model: options.normalizeModel?.(providerMeta.key, rawModel) ?? rawModel,
      availableModels: models,
      isSelectable: isReady,
      isPrimary: options.primaryProviderKey === providerMeta.key,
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
