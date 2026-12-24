import { ProviderReplyError } from '../process/provider-reply-error.js'

export const ACP_ERROR_CODES = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  AUTH_REQUIRED: -32000,
  RESOURCE_NOT_FOUND: -32002,
} as const

const AUTH_FAILURE_DETAIL_PATTERN = /\b(authenticat\w*|credentials?|log[\s-]?in)\b/i

export class AcpRequestError extends ProviderReplyError {
  readonly code: number
  readonly data: unknown
  readonly method: string

  constructor(
    method: string,
    code: number,
    message: string,
    data?: unknown,
  ) {
    super(message)
    this.name = 'AcpRequestError'
    this.method = method
    this.code = code
    this.data = data
  }
}

export class AcpTransportError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'AcpTransportError'
  }
}

export class AcpTimeoutError extends Error {
  readonly method: string
  readonly timeoutMs: number

  constructor(method: string, timeoutMs: number, label = 'ACP') {
    super(`${label} RPC ${method} timed out after ${String(timeoutMs / 1000)}s`)
    this.name = 'AcpTimeoutError'
    this.method = method
    this.timeoutMs = timeoutMs
  }
}

export class AcpProcessExitedError extends Error {
  readonly code: number | null
  readonly signal: NodeJS.Signals | null
  readonly stderrTail: string

  constructor(
    message: string,
    details: {
      code: number | null
      signal: NodeJS.Signals | null
      stderrTail?: string
    },
  ) {
    super(message)
    this.name = 'AcpProcessExitedError'
    this.code = details.code
    this.signal = details.signal
    this.stderrTail = details.stderrTail ?? ''
  }
}

/**
 * Classifies ACP errors that indicate missing or expired authentication.
 * Matches T3 Code's `provider-acp-registry` probe classification: explicit
 * JSON-RPC `-32000` (auth required) or authentication failure wording.
 */
export function isAcpAuthRequiredError(error: unknown): boolean {
  if (error instanceof AcpRequestError) {
    if (error.code === ACP_ERROR_CODES.AUTH_REQUIRED) return true
    return AUTH_FAILURE_DETAIL_PATTERN.test(error.message)
  }
  if (error instanceof Error) {
    return AUTH_FAILURE_DETAIL_PATTERN.test(error.message)
  }
  return false
}
