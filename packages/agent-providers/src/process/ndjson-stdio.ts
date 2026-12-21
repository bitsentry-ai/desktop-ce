import type { ChildProcessWithoutNullStreams } from 'child_process'
import type { AgentProvidersLogger } from '../logger.js'
import { terminateProcessTree } from './local-process.js'

export const DEFAULT_RPC_REQUEST_TIMEOUT_MS = 60_000
export const DEFAULT_RPC_STDERR_BUFFER = 8_192
export const DEFAULT_RPC_MAX_LINE_BYTES = 64 * 1024 * 1024

export class NdjsonLineBuffer {
  private remainder = ''

  constructor(private readonly maxLineBytes: number) {}

  reset(): void {
    this.remainder = ''
  }

  push(
    chunk: string,
    handlers: {
      onLine(line: string): void
      onLineTooLong(line: string): void
      onRemainderOverflow(limitMb: number): void
    },
  ): void {
    const lines = (this.remainder + chunk).split(/\r?\n/)
    this.remainder = lines.pop() ?? ''

    if (Buffer.byteLength(this.remainder, 'utf8') > this.maxLineBytes) {
      this.remainder = ''
      handlers.onRemainderOverflow(Math.round(this.maxLineBytes / (1024 * 1024)))
      return
    }

    for (const line of lines) {
      if (Buffer.byteLength(line, 'utf8') > this.maxLineBytes) {
        handlers.onLineTooLong(line)
        continue
      }
      handlers.onLine(line)
    }
  }

  flushTrailing(onLine: (line: string) => void): void {
    if (this.remainder.trim().length === 0) return
    const trailing = this.remainder
    this.remainder = ''
    onLine(trailing)
  }
}

export function writeNdjsonLine(
  child: ChildProcessWithoutNullStreams | null,
  closed: boolean,
  message: unknown,
  logger: AgentProvidersLogger,
  logPrefix: string,
): boolean {
  if (closed || child?.stdin.writable !== true) return false
  try {
    child.stdin.write(`${JSON.stringify(message)}\n`)
    return true
  } catch (error) {
    logger.warn(`${logPrefix} Failed to write message to stdin:`, error)
    return false
  }
}

export function terminateRpcChild(
  child: ChildProcessWithoutNullStreams | null,
  logger: AgentProvidersLogger,
  logPrefix: string,
  graceMs?: number,
): Promise<void> {
  if (child === null) return Promise.resolve()
  child.stdout.removeAllListeners()
  child.stderr.removeAllListeners()
  const options = graceMs === undefined ? undefined : { graceMs }
  return terminateProcessTree(child, options).then((result) => {
    if (result.outcome === 'termination-unconfirmed') {
      logger.warn(`${logPrefix} Unable to confirm process termination (pid=${String(result.pid)})`)
    }
  })
}
