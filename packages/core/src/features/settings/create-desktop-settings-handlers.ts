import { z } from 'zod'
import type { SettingsUseCases } from './application/ports'
import type {
  GeneralSettings,
  SecurityPolicy,
} from './contracts'

const generalSettingsPatchSchema: z.ZodType<Partial<GeneralSettings>> = z
  .object({
    organizationName: z.string(),
    timezone: z.string(),
    dateFormat: z.string(),
    timeFormat: z.string(),
    language: z.string(),
    defaultDashboard: z.string(),
    maintenanceMode: z.boolean(),
    maintenanceMessage: z.string().optional(),
    lastUsedExternalSourceId: z.string().nullable().optional(),
  })
  .partial()

const securityPolicyPatchSchema: z.ZodType<Partial<SecurityPolicy>> = z
  .object({
    passwordMinLength: z.number(),
    passwordRequireUppercase: z.boolean(),
    passwordRequireLowercase: z.boolean(),
    passwordRequireNumbers: z.boolean(),
    passwordRequireSpecialChars: z.boolean(),
    passwordExpirationDays: z.number(),
    sessionTimeoutMinutes: z.number(),
    rememberMeExpiryHours: z.number(),
    maxLoginAttempts: z.number(),
    lockoutDurationMinutes: z.number(),
    twoFactorRequired: z.boolean(),
    twoFactorGracePeriodDays: z.number(),
    twoFactorEnabledDate: z.string().optional(),
    twoFactorEnforcementMode: z.enum(['warn', 'block']),
    ipWhitelistEnabled: z.boolean(),
    ipWhitelist: z.array(z.string()),
  })
  .partial()

function createSettingsDataPayloadSchema<T>(dataSchema: z.ZodType<T>) {
  return z.object({
    data: dataSchema,
    userId: z.number().optional(),
  })
}

const generalSettingsPayloadSchema = createSettingsDataPayloadSchema(
  generalSettingsPatchSchema,
)
const securityPolicyPayloadSchema = createSettingsDataPayloadSchema(
  securityPolicyPatchSchema,
)
const initializeDefaultsPayloadSchema = z
  .object({
    userId: z.number().optional(),
  })
  .optional()
  .default({})

export function createDesktopSettingsHandlers(
  settingsUseCases: SettingsUseCases,
){
  return {
    'settings:getGeneral': async () => {
      return settingsUseCases.getGeneralSettings()
    },

    'settings:updateGeneral': async (payload: unknown) => {
      const { data, userId } = generalSettingsPayloadSchema.parse(payload)
      return settingsUseCases.updateGeneralSettings(data, userId ?? 1)
    },

    'settings:getSecurity': async () => {
      return settingsUseCases.getSecurityPolicy()
    },

    'settings:updateSecurity': async (payload: unknown) => {
      const { data, userId } = securityPolicyPayloadSchema.parse(payload)
      return settingsUseCases.updateSecurityPolicy(data, userId ?? 1)
    },

    'settings:initializeDefaults': async (payload: unknown) => {
      const { userId } = initializeDefaultsPayloadSchema.parse(payload)
      await settingsUseCases.initializeDefaults(userId ?? 1)
      return { success: true }
    },
  }
}
