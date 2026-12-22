import type { JsonObject } from '../json.types'
import { z } from "zod";

export interface User {
  id: number;
  firstName?: string;
  lastName?: string;
  email: string;
  role?: {
    id: number;
    name: string;
  };
  status?: {
    id: number;
    name: string;
  };
  createdAt: string;
  updatedAt: string;
  deletedAt?: string;
}

export interface CurrentUser extends User {
  totpEnabled?: boolean;
  emailOtpEnabled?: boolean;
  passkeyEnabled?: boolean;
}

// Magic Link types
export interface MagicLinkRequest {
  email: string;
}

export interface MagicLinkResponse {
  success: boolean;
  message: string;
  expiresInSeconds?: number;
}

export interface MagicLinkVerifyRequest {
  token: string;
}

export interface MagicLinkVerifyResponse {
  token: string;
  refreshToken: string;
  tokenExpires: number;
  user: User;
  rememberMeExpiryHours?: number;
}

// Email OTP types
export interface EmailOtpRequest {
  email: string;
}

export interface EmailOtpResponse {
  success: boolean;
  message: string;
  otpId?: string;
  expiresAt?: string;
}

export interface EmailOtpVerifyRequest {
  email: string;
  otp: string;
}

export interface EmailOtpVerifyResponse {
  success: boolean;
  message: string;
  token?: string;
  requiresPassword?: boolean;
  user?: User;
}

export const providerKeySchema = z.enum([
  "groq",
  "kilocode",
  "openai",
  "openai_compatible",
  "anthropic",
  "gemini",
  "openrouter",
]);
export const providerTypeSchema = z.enum([
  "research_lab",
  "third_party",
  "self_hosted",
]);

export interface GeneralSettingsDto {
  organizationName: string;
  timezone: string;
  dateFormat: string;
  timeFormat: string;
  language: string;
  defaultDashboard: string;
  maintenanceMode: boolean;
  maintenanceMessage?: string;
  lastUsedExternalSourceId?: string | null;
}

export interface SecurityPolicyDto {
  passwordMinLength: number;
  passwordRequireUppercase: boolean;
  passwordRequireLowercase: boolean;
  passwordRequireNumbers: boolean;
  passwordRequireSpecialChars: boolean;
  passwordExpirationDays: number;
  sessionTimeoutMinutes: number;
  rememberMeExpiryHours: number;
  maxLoginAttempts: number;
  lockoutDurationMinutes: number;
  twoFactorRequired: boolean;
  twoFactorGracePeriodDays: number;
  twoFactorEnabledDate?: string;
  twoFactorEnforcementMode: "warn" | "block";
  ipWhitelistEnabled: boolean;
  ipWhitelist: string[];
}

// LLM Provider Types
export type ProviderKey =
  z.infer<typeof providerKeySchema>;
export type ProviderType = z.infer<typeof providerTypeSchema>;

export interface LLMProviderDto {
  id: string;
  providerKey: ProviderKey;
  displayName: string;
  providerType: ProviderType;
  baseUrl: string;
  hasApiKey: boolean;
  isConfigured: boolean;
  contextWindow?: number | null;
  model: string | null;
  availableModels: string[];
  isPrimary: boolean;
  isSelectable: boolean;
  lastTestedAt: string | null;
  testStatus: "success" | "error" | null;
  createdAt: string;
  updatedAt: string;
}

export interface SaveProviderRequest {
  contextWindow?: number | null;
  providerKey: ProviderKey;
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  availableModels?: string[];
  isPrimary?: boolean;
}

export interface ListModelsRequest {
  providerKey: ProviderKey;
  apiKey?: string;
  baseUrl?: string;
}

export interface ListModelsResponse {
  providerKey: ProviderKey;
  models: string[];
  count: number;
  fetchedAt: string;
}

export interface TestConnectionRequest {
  providerKey: ProviderKey;
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  requestId?: string;
}

export interface TestConnectionResponse {
  ok: boolean;
  message: string;
  latencyMs: number;
  responseText: string;
  requestId: string;
}

// Audit Logs
export interface AuditLog {
  id: string;
  action: string;
  resource: string;
  resourceId?: string;
  userId?: number;
  userEmail?: string;
  ipAddress?: string;
  userAgent?: string;
  metadata?: JsonObject;
  createdAt: string;
}

export interface AuditLogQuery {
  action?: string;
  resource?: string;
  userId?: number;
  startDate?: string;
  endDate?: string;
  page?: number;
  limit?: number;
}
