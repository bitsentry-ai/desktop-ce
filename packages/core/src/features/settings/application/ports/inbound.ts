import type {
  GeneralSettings,
  SecurityPolicy,
  UpdateGeneralSettingsInput,
  UpdateSecurityPolicyInput,
} from '../../contracts';

export interface SettingsUseCases {
  initializeDefaults(userId?: number): Promise<void>;
  getGeneralSettings(): Promise<GeneralSettings>;
  updateGeneralSettings(
    input: UpdateGeneralSettingsInput,
    userId: number | string,
  ): Promise<GeneralSettings>;
  getSecurityPolicy(): Promise<SecurityPolicy>;
  updateSecurityPolicy(
    input: UpdateSecurityPolicyInput,
    userId: number | string,
  ): Promise<SecurityPolicy>;
}
