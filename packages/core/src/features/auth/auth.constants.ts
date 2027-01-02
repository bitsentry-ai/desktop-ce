import { z } from 'zod'

const authErrorCodeSchema = z.enum([
  'USER_NOT_FOUND',
  'INVALID_TEMP_TOKEN',
  'INVALID_TOKEN_TYPE',
  'TOKEN_EXPIRED',
  'MISSING_USER_ID',
  'INVALID_TOTP',
  'TOTP_NOT_ENABLED',
  'INVALID_EMAIL_OTP',
  'INVALID_2FA_METHOD',
  'WRONG_PROVIDER',
  'NO_PASSWORD_SET',
  'INVALID_PASSWORD',
  'ACCOUNT_INACTIVE',
  'EMAIL_NOT_CONFIRMED',
])

export const AUTH_ERROR_CODES = authErrorCodeSchema.enum

const authFieldErrorSchema = z.enum([
  'incorrectPassword',
  'emailNotConfirmed',
  'accountInactive',
  'userNotFound',
  'notFound',
  'noPasswordSet',
  'invalidTotpToken',
  'totpNotEnabled',
])

export const AUTH_FIELD_ERRORS = {
  INCORRECT_PASSWORD: authFieldErrorSchema.enum.incorrectPassword,
  EMAIL_NOT_CONFIRMED: authFieldErrorSchema.enum.emailNotConfirmed,
  ACCOUNT_INACTIVE: authFieldErrorSchema.enum.accountInactive,
  USER_NOT_FOUND: authFieldErrorSchema.enum.userNotFound,
  NOT_FOUND: authFieldErrorSchema.enum.notFound,
  NO_PASSWORD_SET: authFieldErrorSchema.enum.noPasswordSet,
  INVALID_TOTP_TOKEN: authFieldErrorSchema.enum.invalidTotpToken,
  TOTP_NOT_ENABLED: authFieldErrorSchema.enum.totpNotEnabled,
} as const
