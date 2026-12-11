import { isRecord } from '../src/shared/values'

export type EvalFetchInput = string | URL | Request

const RETRYABLE_FETCH_ERROR_RE =
  /fetch failed|econnreset|etimedout|econnrefused|epipe|socket hang up|und_err_(?:connect_timeout|headers_timeout|body_timeout|socket)/i

const isRetryableStatus = (status: number) =>
  status === 429 || status === 500 || status === 502 || status === 503

/** Resolves the URL string from any fetch input form. */
export function resolveEvalFetchUrl(input: EvalFetchInput): string {
  if (typeof input === 'string') return input
  return input instanceof URL ? input.toString() : input.url
}

function parseRetryAfterMs(raw: string | null): number {
  if (!raw) return 0
  const sec = Number(raw)
  if (Number.isFinite(sec) && sec > 0) return sec * 1000
  const ts = Date.parse(raw)
  return Number.isFinite(ts) && ts > Date.now() ? ts - Date.now() : 0
}

function retryWaitMs(res: Response, attempt: number): number {
  const rawReset = Number(res.headers.get('x-ratelimit-reset') ?? '0')
  let resetMs = 0
  if (Number.isFinite(rawReset) && rawReset > 1e12) resetMs = rawReset - Date.now()
  else if (Number.isFinite(rawReset) && rawReset > 0) resetMs = rawReset * 1000 - Date.now()
  const retryMs = parseRetryAfterMs(res.headers.get('retry-after'))
  return Math.min(Math.max(resetMs, retryMs, (attempt + 1) * 15_000), 65_000) + 500
}

function isRetryableFetchError(err: unknown): boolean {
  if (!(err instanceof Error)) return RETRYABLE_FETCH_ERROR_RE.test(String(err))
  if (RETRYABLE_FETCH_ERROR_RE.test(err.message)) return true
  const cause = err.cause
  if (cause instanceof Error && RETRYABLE_FETCH_ERROR_RE.test(cause.message)) return true
  if (isRecord(cause) && typeof cause.code === 'string' && RETRYABLE_FETCH_ERROR_RE.test(cause.code)) return true
  return false
}

function abortErrorOf(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason
  return new DOMException('The operation was aborted.', 'AbortError')
}

function sleepWithSignal(ms: number, signal?: AbortSignal | null): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortErrorOf(signal))
  if (ms <= 0) return Promise.resolve()
  if (!signal) return new Promise((resolve) => setTimeout(resolve, ms))
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(abortErrorOf(signal))
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function readPaceMs(): number {
  const n = Number(process.env.EVAL_MIN_REQUEST_INTERVAL_MS ?? '0')
  return Number.isFinite(n) && n > 0 ? n : 0
}

let nextLiveFetchAt = 0

/** Performs a live eval fetch with no redirects, rate-limit pacing, and transient retry backoff. */
export async function liveEvalFetchWithRetry(
  realFetch: typeof fetch,
  input: EvalFetchInput,
  init?: RequestInit,
): Promise<Response> {
  const paceMs = readPaceMs()
  const reqInit: RequestInit = { ...init, redirect: 'error' }
  const signal = reqInit.signal ?? (input instanceof Request ? input.signal : undefined)
  const maxAttempts = 6
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const slot = Math.max(nextLiveFetchAt, Date.now())
    if (paceMs > 0) nextLiveFetchAt = slot + paceMs
    await sleepWithSignal(slot - Date.now(), signal)
    let res: Response
    try {
      res = await realFetch(input, reqInit)
    } catch (err) {
      if (signal?.aborted || !isRetryableFetchError(err) || attempt === maxAttempts - 1) throw err
      nextLiveFetchAt = Math.max(nextLiveFetchAt, Date.now() + Math.min((attempt + 1) * 15_000, 65_000) + 500)
      continue
    }
    if (!isRetryableStatus(res.status) || attempt === maxAttempts - 1) return res
    nextLiveFetchAt = Math.max(nextLiveFetchAt, Date.now() + retryWaitMs(res, attempt))
  }
  throw new Error('liveEvalFetchWithRetry exhausted attempts')
}
