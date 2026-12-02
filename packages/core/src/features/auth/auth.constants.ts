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

export const AUTH_ERROR_CODES = {
  USER_NOT_FOUND: authErrorCodeSchema.enum.USER_NOT_FOUND,
  INVALID_TEMP_TOKEN: authErrorCodeSchema.enum.INVALID_TEMP_TOKEN,
  INVALID_TOKEN_TYPE: authErrorCodeSchema.enum.INVALID_TOKEN_TYPE,
  TOKEN_EXPIRED: authErrorCodeSchema.enum.TOKEN_EXPIRED,
  MISSING_USER_ID: authErrorCodeSchema.enum.MISSING_USER_ID,
  INVALID_TOTP: authErrorCodeSchema.enum.INVALID_TOTP,
  TOTP_NOT_ENABLED: authErrorCodeSchema.enum.TOTP_NOT_ENABLED,
  INVALID_EMAIL_OTP: authErrorCodeSchema.enum.INVALID_EMAIL_OTP,
  INVALID_2FA_METHOD: authErrorCodeSchema.enum.INVALID_2FA_METHOD,
  WRONG_PROVIDER: authErrorCodeSchema.enum.WRONG_PROVIDER,
  NO_PASSWORD_SET: authErrorCodeSchema.enum.NO_PASSWORD_SET,
  INVALID_PASSWORD: authErrorCodeSchema.enum.INVALID_PASSWORD,
  ACCOUNT_INACTIVE: authErrorCodeSchema.enum.ACCOUNT_INACTIVE,
  EMAIL_NOT_CONFIRMED: authErrorCodeSchema.enum.EMAIL_NOT_CONFIRMED,
} as const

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
