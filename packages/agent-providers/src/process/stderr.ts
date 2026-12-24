const DEFAULT_MAX_STDERR_TAIL_CHARS = 4_096
const ESC_CHAR_CODE = 0x1b
const BEL_CHAR_CODE = 0x07

function skipCsiSequence(input: string, start: number): number {
  let index = start
  while (index < input.length) {
    const code = input.charCodeAt(index)
    index += 1
    if (code >= 0x40 && code <= 0x7e) break
  }
  return index
}

function skipOscSequence(input: string, start: number): number {
  let index = start
  while (index < input.length) {
    const code = input.charCodeAt(index)
    if (code === BEL_CHAR_CODE) return index + 1
    if (code === ESC_CHAR_CODE && input[index + 1] === '\\') return index + 2
    index += 1
  }
  return index
}

/**
 * Strips ANSI CSI (`ESC [ ...`) and OSC (`ESC ] ... BEL/ST`) escape sequences
 * in a single linear pass without control-character regexes.
 */
export function stripAnsiEscapes(input: string): string {
  if (!input.includes('\u001B')) return input
  let out = ''
  let i = 0
  while (i < input.length) {
    if (input.charCodeAt(i) !== ESC_CHAR_CODE) {
      out += input[i]
      i += 1
      continue
    }

    const next = input[i + 1]
    if (next === '[') {
      i = skipCsiSequence(input, i + 2)
    } else if (next === ']') {
      i = skipOscSequence(input, i + 2)
    } else {
      i += 1
    }
  }
  return out
}

const SECRET_PATTERNS: ReadonlyArray<{ pattern: RegExp; replacement: string }> = [
  // Authorization headers (Bearer / Basic).
  {
    pattern: /\b(Authorization\s*:\s*(?:Bearer|Basic)\s+)[^\s'",;]+/gi,
    replacement: '$1[REDACTED]',
  },
  // Standalone Bearer / Basic auth credentials.
  {
    pattern: /\b((?:Bearer|Basic)\s+)[A-Za-z0-9._~+/=-]{8,}/g,
    replacement: '$1[REDACTED]',
  },
  // x-api-key header values.
  {
    pattern: /\b(x-api-key\s*:\s*)[^\s'",;]+/gi,
    replacement: '$1[REDACTED]',
  },
  // JSON apiKey / api_key fields.
  {
    pattern: /("(?:api_?key|access_?token|secret_?key)"\s*:\s*")[^"]+(")/gi,
    replacement: '$1[REDACTED]$2',
  },
  // AWS_SECRET_ACCESS_KEY env/key-value assignments.
  {
    pattern: /\b(AWS_SECRET_ACCESS_KEY\s*[=:]\s*)[^\s'",;]+/gi,
    replacement: '$1[REDACTED]',
  },
  // URL embedded credentials: https://user:secret@host
  {
    pattern: /(\bhttps?:\/\/[^/\s:@]+:)[^@\s/]+@/gi,
    replacement: '$1[REDACTED]@',
  },
  // A key that a provider refused and repeats, for example "Incorrect API key provided: abc123".
  {
    pattern: /(?<![a-z])(api[ _-]?key(?: provided)?\s*[=:]\s*[\\"']*)(?=[^\s\\'",;&]*(?:[\d*]|\.\.))[^\s\\'",;&]{5,}[^\s\\'",;&.]/gi,
    replacement: '$1[REDACTED]',
  },
  // Well-known API key prefixes (Anthropic, OpenAI, Google, Groq, xAI).
  {
    pattern: /\b(?:sk-ant-[\w-]{12,}|sk-[\w-]{16,}|AIza[\w-]{20,}|gsk_\w{16,}|xai-[\w-]{16,})\b/g,
    replacement: '[REDACTED_KEY]',
  },
  // Well-known token prefixes (GitHub, Slack).
  {
    pattern: /\b(?:github_pat_\w{16,}|gh[pousr]_[A-Za-z0-9]{16,}|xox[baprs]-[A-Za-z0-9-]{12,})\b/g,
    replacement: '[REDACTED_KEY]',
  },
  // Query parameters carrying tokens/keys.
  {
    pattern: /([?&](?:api_?key|token|access_token|secret|password)=)[^&\s]+/gi,
    replacement: '$1[REDACTED]',
  },
]

/** Strips ANSI escapes and redacts known secret formats without trimming whitespace. */
export function redactStderrSecrets(raw: string): string {
  let sanitized = stripAnsiEscapes(raw)
  for (const { pattern, replacement } of SECRET_PATTERNS) {
    sanitized = sanitized.replace(pattern, replacement)
  }
  return sanitized
}

/** Redacts an error and its causes in place, so their types stay. The stack repeats the message. */
export function redactError(error: unknown, redact = redactStderrSecrets): void {
  if (!(error instanceof Error)) return
  const { message, stack } = error
  // Some errors, such as DOMException, refuse an assignment.
  Object.defineProperty(error, 'message', { value: redact(message), configurable: true, writable: true })
  if (stack !== undefined) Object.defineProperty(error, 'stack', { value: redact(stack), configurable: true, writable: true })
  redactError(error.cause, redact)
}

/**
 * Strips ANSI control codes, redacts credentials/tokens, and bounds the tail
 * length before subprocess stderr is surfaced in error messages.
 */
export function sanitizeStderrTail(
  raw: string,
  maxChars = DEFAULT_MAX_STDERR_TAIL_CHARS,
): string {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return ''

  const sanitized = redactStderrSecrets(trimmed)
  if (sanitized.length > maxChars) {
    return sanitized.slice(-maxChars)
  }

  return sanitized
}
