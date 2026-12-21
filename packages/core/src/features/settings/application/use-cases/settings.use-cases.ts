import type { SettingsUseCases } from "../ports/inbound";
import type { SettingsRepositoryPort } from "../ports/outbound";
import type {
  GeneralSettings,
  SecurityPolicy,
  UpdateGeneralSettingsInput,
  UpdateSecurityPolicyInput,
} from "../../contracts";
import {
  booleanValue,
  numberValue,
  stringArrayValue,
  stringValue,
} from "../../../../shared/values";

interface SettingUpdate {
  key: string;
  value: unknown;
  type: string;
  userId: number;
}

function normalizeUserId(userId: number | string): number {
  return typeof userId === "string" ? Number.parseInt(userId, 10) : userId;
}

function toSettingType(value: unknown): string {
  if (typeof value === "boolean") return "boolean";
  if (typeof value === "number") return "number";
  if (Array.isArray(value) || typeof value === "object") return "json";
  return "string";
}

function normalizeLastUsedExternalSourceId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

function settingUpdates(
  prefix: string,
  input: UpdateGeneralSettingsInput | UpdateSecurityPolicyInput,
  userId: number,
): SettingUpdate[] {
  const updates: SettingUpdate[] = [];
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined) continue;
    updates.push({ key: `${prefix}.${key}`, value, type: toSettingType(value), userId });
  }
  return updates;
}

const GENERAL_STRING_KEYS = [
  "defaultDashboard",
  "dateFormat",
  "language",
  "maintenanceMessage",
  "organizationName",
  "timeFormat",
  "timezone",
] as const;

const SECURITY_NUMBER_KEYS = [
  "lockoutDurationMinutes",
  "maxLoginAttempts",
  "passwordExpirationDays",
  "passwordMinLength",
  "rememberMeExpiryHours",
  "sessionTimeoutMinutes",
  "twoFactorGracePeriodDays",
] as const;

const SECURITY_BOOLEAN_KEYS = [
  "ipWhitelistEnabled",
  "passwordRequireLowercase",
  "passwordRequireNumbers",
  "passwordRequireSpecialChars",
  "passwordRequireUppercase",
  "twoFactorRequired",
] as const;

const GENERAL_STRING_KEY_SET: ReadonlySet<string> = new Set(GENERAL_STRING_KEYS);
const SECURITY_NUMBER_KEY_SET: ReadonlySet<string> = new Set(SECURITY_NUMBER_KEYS);
const SECURITY_BOOLEAN_KEY_SET: ReadonlySet<string> = new Set(SECURITY_BOOLEAN_KEYS);

function assignGeneralSetting(
  settings: GeneralSettings,
  key: string,
  value: unknown,
): void {
  if (key === "maintenanceMode") {
    const normalized = booleanValue(value);
    if (normalized !== undefined) settings.maintenanceMode = normalized;
    return;
  }
  if (!GENERAL_STRING_KEY_SET.has(key)) return;
  const normalized = stringValue(value);
  if (normalized !== undefined) {
    settings[key as (typeof GENERAL_STRING_KEYS)[number]] = normalized;
  }
}

function assignSecurityPolicySetting(
  policy: SecurityPolicy,
  key: string,
  value: unknown,
): void {
  if (key === "ipWhitelist") {
    const normalized = stringArrayValue(value);
    if (normalized !== undefined) policy.ipWhitelist = normalized;
  } else if (key === "twoFactorEnabledDate") {
    policy.twoFactorEnabledDate = stringValue(value);
  } else if (key === "twoFactorEnforcementMode") {
    if (value === "warn" || value === "block") policy.twoFactorEnforcementMode = value;
  } else if (SECURITY_NUMBER_KEY_SET.has(key)) {
    const normalized = numberValue(value);
    if (normalized !== undefined) policy[key as (typeof SECURITY_NUMBER_KEYS)[number]] = normalized;
  } else if (SECURITY_BOOLEAN_KEY_SET.has(key)) {
    const normalized = booleanValue(value);
    if (normalized !== undefined) policy[key as (typeof SECURITY_BOOLEAN_KEYS)[number]] = normalized;
  }
}

export class SettingsUseCasesImpl implements SettingsUseCases {
  constructor(private readonly settingRepository: SettingsRepositoryPort) {}

  async initializeDefaults(userId?: number): Promise<void> {
    if (userId === undefined || userId === 0) {
      return;
    }

    const defaultSettings: Array<{
      key: string;
      value: unknown;
      type: string;
    }> = [
      { key: "general.organizationName", value: "BitSentry", type: "string" },
      { key: "general.timezone", value: "UTC", type: "string" },
      { key: "general.dateFormat", value: "YYYY-MM-DD", type: "string" },
      { key: "general.timeFormat", value: "24h", type: "string" },
      { key: "general.language", value: "en", type: "string" },
      { key: "general.defaultDashboard", value: "overview", type: "string" },
      { key: "general.maintenanceMode", value: false, type: "boolean" },
      { key: "security.passwordMinLength", value: 8, type: "number" },
      {
        key: "security.passwordRequireUppercase",
        value: true,
        type: "boolean",
      },
      {
        key: "security.passwordRequireLowercase",
        value: true,
        type: "boolean",
      },
      { key: "security.passwordRequireNumbers", value: true, type: "boolean" },
      {
        key: "security.passwordRequireSpecialChars",
        value: true,
        type: "boolean",
      },
      { key: "security.passwordExpirationDays", value: 90, type: "number" },
      { key: "security.sessionTimeoutMinutes", value: 30, type: "number" },
      { key: "security.rememberMeExpiryHours", value: 336, type: "number" },
      { key: "security.maxLoginAttempts", value: 5, type: "number" },
      { key: "security.lockoutDurationMinutes", value: 30, type: "number" },
      { key: "security.twoFactorRequired", value: false, type: "boolean" },
      { key: "security.twoFactorGracePeriodDays", value: 30, type: "number" },
      {
        key: "security.twoFactorEnforcementMode",
        value: "warn",
        type: "string",
      },
      { key: "security.ipWhitelistEnabled", value: false, type: "boolean" },
      { key: "security.ipWhitelist", value: [], type: "json" },
    ];

    const existingKeys = (
      await this.settingRepository.findManyByKeys(
        defaultSettings.map((setting) => setting.key),
      )
    ).map((setting) => setting.key);

    const missingSettings = defaultSettings.filter(
      (setting) => !existingKeys.includes(setting.key),
    );

    if (missingSettings.length === 0) {
      return;
    }

    await this.settingRepository.upsertMany(
      missingSettings.map((setting) => ({ ...setting, userId })),
    );
  }

  async getGeneralSettings(): Promise<GeneralSettings> {
    const settings = await this.settingRepository.findByKeyPrefix("general.");

    const generalSettings: GeneralSettings = {
      organizationName: "",
      timezone: "UTC",
      dateFormat: "YYYY-MM-DD",
      timeFormat: "24h",
      language: "en",
      defaultDashboard: "overview",
      maintenanceMode: false,
    };

    for (const setting of settings) {
      const key = setting.key.replace("general.", "");
      if (
        key === "lastUsedExternalSourceId" ||
        // Legacy key used before the field was renamed. Read it as a fallback
        // so existing installs keep their remembered source on first load.
        key === "primaryExternalSourceId"
      ) {
        const normalized = normalizeLastUsedExternalSourceId(setting.value);
        if (
          normalized !== undefined &&
          generalSettings.lastUsedExternalSourceId === undefined
        ) {
          generalSettings.lastUsedExternalSourceId = normalized;
        }
        continue;
      }

      assignGeneralSetting(generalSettings, key, setting.value);
    }

    return generalSettings;
  }

  async updateGeneralSettings(
    input: UpdateGeneralSettingsInput,
    userIdValue: number | string,
  ): Promise<GeneralSettings> {
    const userId = normalizeUserId(userIdValue);
    const { lastUsedExternalSourceId, ...otherGeneralSettings } = input;

    if (lastUsedExternalSourceId !== undefined) {
      const normalizedLastUsedExternalSourceId =
        normalizeLastUsedExternalSourceId(lastUsedExternalSourceId);

      if (normalizedLastUsedExternalSourceId !== undefined) {
        await this.settingRepository.upsert(
          "general.lastUsedExternalSourceId",
          normalizedLastUsedExternalSourceId,
          "string",
          userId,
        );
      } else {
        await this.settingRepository.remove("general.lastUsedExternalSourceId");
      }
      // Always drop the legacy row so a stale fallback can't resurrect
      // after the user clears or changes their selection.
      await this.settingRepository.remove("general.primaryExternalSourceId");
    }

    const updates = settingUpdates("general", otherGeneralSettings, userId);

    if (updates.length > 0) {
      await this.settingRepository.upsertMany(updates);
    }

    return this.getGeneralSettings();
  }

  async getSecurityPolicy(): Promise<SecurityPolicy> {
    const settings = await this.settingRepository.findByKeyPrefix("security.");

    const securityPolicy: SecurityPolicy = {
      passwordMinLength: 8,
      passwordRequireUppercase: true,
      passwordRequireLowercase: true,
      passwordRequireNumbers: true,
      passwordRequireSpecialChars: true,
      passwordExpirationDays: 90,
      sessionTimeoutMinutes: 30,
      rememberMeExpiryHours: 336,
      maxLoginAttempts: 5,
      lockoutDurationMinutes: 30,
      twoFactorRequired: false,
      twoFactorGracePeriodDays: 30,
      twoFactorEnabledDate: undefined,
      twoFactorEnforcementMode: "warn",
      ipWhitelistEnabled: false,
      ipWhitelist: [],
    };

    for (const setting of settings) {
      const key = setting.key.replace("security.", "");
      assignSecurityPolicySetting(securityPolicy, key, setting.value);
    }

    if (
      securityPolicy.twoFactorRequired &&
      securityPolicy.twoFactorEnabledDate === undefined
    ) {
      securityPolicy.twoFactorEnabledDate = new Date().toISOString();
    }

    return securityPolicy;
  }

  async updateSecurityPolicy(
    input: UpdateSecurityPolicyInput,
    userIdValue: number | string,
  ): Promise<SecurityPolicy> {
    const userId = normalizeUserId(userIdValue);
    const currentPolicy = await this.getSecurityPolicy();

    if (input.twoFactorRequired !== undefined) {
      if (input.twoFactorRequired && !currentPolicy.twoFactorRequired) {
        await this.settingRepository.upsert(
          "security.twoFactorEnabledDate",
          new Date().toISOString(),
          "string",
          userId,
          "Timestamp when 2FA requirement was enabled",
        );
      } else if (!input.twoFactorRequired) {
        await this.settingRepository.remove("security.twoFactorEnabledDate");
      }
    }

    const updates = settingUpdates("security", input, userId);

    if (updates.length > 0) {
      await this.settingRepository.upsertMany(updates);
    }

    return this.getSecurityPolicy();
  }
}
