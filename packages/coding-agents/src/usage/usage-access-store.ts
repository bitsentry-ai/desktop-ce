import {
  AGENT_PROVIDER_KEYS,
  agentUsageAccessSchema,
  type AgentProviderKey,
  type AgentUsageAccess,
} from '@bitsentry-ce/core/features/agent-usage'
import { z } from 'zod'
import type { CodingAgentsSettingsStore } from '../coding-agents-provider.service.js'

const ACCESS_SETTING_KEY = 'agent_usage_access'
const storedAccessSchema = z.object(
  Object.fromEntries(AGENT_PROVIDER_KEYS.map((provider) => [provider, z.boolean().catch(false)])),
)

function accessFrom(stored: Partial<Record<AgentProviderKey, boolean>>): AgentUsageAccess {
  return agentUsageAccessSchema.parse(
    Object.fromEntries(AGENT_PROVIDER_KEYS.map((provider) => [provider, stored[provider] === true])),
  )
}

function parseStoredAccess(value: string): Partial<Record<AgentProviderKey, boolean>> {
  try {
    const parsed = storedAccessSchema.safeParse(JSON.parse(value))
    if (parsed.success) return parsed.data
  } catch {
    return {}
  }
  return {}
}

/**
 * The user's consent to read each CLI's history and limits. Off until the user
 * turns it on, and stored in the app settings next to the coding agent settings.
 */
export class UsageAccessStore {
  private access: Promise<AgentUsageAccess> | undefined
  private writing: Promise<unknown> = Promise.resolve()

  constructor(private readonly db: CodingAgentsSettingsStore) {}

  async get(): Promise<AgentUsageAccess> {
    this.access ??= this.load().catch((error: unknown) => {
      this.access = undefined
      throw error
    })
    return { ...(await this.access) }
  }

  private async load(): Promise<AgentUsageAccess> {
    const row = await this.db.setting.findUnique({ where: { key: ACCESS_SETTING_KEY } })
    if (typeof row?.value === 'string') return accessFrom(parseStoredAccess(row.value))
    return accessFrom({})
  }

  /** Changes run one after another, so two providers turned on at once both stay on. */
  set(provider: AgentProviderKey, allowed: boolean): Promise<AgentUsageAccess> {
    const result = this.writing.then(() => this.write(provider, allowed))
    this.writing = result.catch(() => undefined)
    return result
  }

  private async write(provider: AgentProviderKey, allowed: boolean): Promise<AgentUsageAccess> {
    const access = { ...(await this.get()), [provider]: allowed }
    const value = JSON.stringify(access)
    await this.db.setting.upsert({
      where: { key: ACCESS_SETTING_KEY },
      create: { key: ACCESS_SETTING_KEY, value },
      update: { value },
    })
    this.access = Promise.resolve(access)
    return { ...access }
  }
}
