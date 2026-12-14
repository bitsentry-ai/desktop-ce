/**
 * SSH journalctl Query Tool
 *
 * Agentic tool for querying remote systemd journals via SSH.
 * Uses allowlisted command builder with no raw shell execution.
 *
 * Guardrails:
 * - Main-process execution only
 * - System SSH identity (no key storage)
 * - Allowlisted journalctl flags only
 */

import { spawn } from 'child_process'
import { createHash } from 'node:crypto'
import { chmodSync, lstatSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { Cause, Effect, Exit, Option } from 'effect'
import { z } from 'zod'
import type {
  ToolContext,
  ToolDefinition,
  ToolResult,
  SshJournalQueryInput,
} from '../types'
import {
  buildSshJournalctlCommand,
  classifySshError,
} from '../shared/ssh-journal-query-builder'
import { OrchestrationError } from '../shared/effect-orchestration'
import { acquireChildProcess } from '../shared/local-process'

const log = console
const SSH_JOURNAL_QUERY_TIMEOUT_MS = 60_000
const SSH_JOURNAL_QUERY_OPERATION = 'SSH journal query'
const MAX_UNIX_SOCKET_PATH_BYTES = 103
const OPENSSH_CONTROL_TEMP_SUFFIX_BYTES = 17
const MAX_SSH_CONTROL_PATH_BYTES = MAX_UNIX_SOCKET_PATH_BYTES - OPENSSH_CONTROL_TEMP_SUFFIX_BYTES

let configuredSshControlBaseDir: string | undefined

/** Configures the base directory (typically Electron `userData`) for SSH ControlMaster sockets. */
export function setSshControlBaseDirectory(directory: string | undefined): void {
  configuredSshControlBaseDir = directory
}

function ensurePrivateControlDirectory(controlDir: string): boolean {
  try {
    mkdirSync(controlDir, { recursive: true, mode: 0o700 })
    const stat = lstatSync(controlDir)
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      return false
    }
    const uid = typeof process.getuid === 'function' ? process.getuid() : undefined
    if (uid !== undefined && stat.uid !== uid) {
      return false
    }
    if ((stat.mode & 0o777) !== 0o700) {
      chmodSync(controlDir, 0o700)
    }
    return true
  } catch {
    return false
  }
}

function fitsControlSocketBudget(socketPath: string): boolean {
  return Buffer.byteLength(socketPath, 'utf8') <= MAX_SSH_CONTROL_PATH_BYTES
}

/** Resolves a safe, sun_path-bounded SSH ControlPath for a given target, or undefined if unavailable. */
export function resolveSshControlPath(
  target: Pick<SshJournalQueryInput, 'username' | 'host' | 'port'>,
  baseDir: string | undefined = configuredSshControlBaseDir,
): string | undefined {
  if (process.platform === 'win32') {
    return undefined
  }

  const targetKey = `${target.username}@${target.host}:${String(target.port ?? 22)}`
  const targetHash = createHash('sha256').update(targetKey).digest('hex').slice(0, 12)
  const socketFileName = `c-${targetHash}`

  const uidSuffix = typeof process.getuid === 'function' ? String(process.getuid()) : 'user'
  const shortFallbackDir = path.join(path.sep, 'tmp', `bs-ssh-${uidSuffix}`)
  const preferredDir = baseDir === undefined ? shortFallbackDir : path.join(baseDir, 'ssh')
  const preferredSocketPath = path.join(preferredDir, socketFileName)
  const controlDir = fitsControlSocketBudget(preferredSocketPath) ? preferredDir : shortFallbackDir
  const socketPath = path.join(controlDir, socketFileName)

  if (!fitsControlSocketBudget(socketPath)) {
    return undefined
  }
  return ensurePrivateControlDirectory(controlDir) ? socketPath : undefined
}

/**
 * Zod schema for ssh_journal_query tool input.
 * Provides runtime validation and type safety.
 */
const sshJournalQuerySchema = z.object({
  sourceId: z.string().optional(),
  host: z.string().min(1).max(253).regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*[a-zA-Z0-9]$|^[a-zA-Z0-9]$/, 'Invalid hostname format'),
  username: z.string().min(1).max(32).regex(/^\w[\w.-]*$/, 'Invalid username format'),
  since: z.string().min(1).max(100).regex(/^[a-zA-Z0-9:\-'" ]+$/, 'Invalid since format'),
  until: z.string().max(100).regex(/^[a-zA-Z0-9:\-'" ]*$/).optional(),
  cursor: z.string().max(500).optional(),
  port: z.number().int().positive().max(65535).optional(),
  units: z.array(z.string().max(255).regex(/^[a-zA-Z0-9._@-]+$/)).max(10).optional(),
  priorities: z.array(z.enum(['emerg', 'alert', 'crit', 'err', 'warning', 'notice', 'info', 'debug'])).max(8).optional(),
  limit: z.number().int().positive().max(100000).optional(),
})

/**
 * Tool output truncation limit (context safety).
 * Large outputs are stored as artifacts with reference returned.
 */
const MAX_TOOL_OUTPUT = 15000  // characters

function appendBoundedOutput(
  current: string,
  chunk: string,
  maxLength: number,
): string {
  if (current.length >= maxLength) {
    return current
  }

  return `${current}${chunk}`.slice(0, maxLength)
}

/**
 * SSH journalctl query tool executor.
 *
 * Executes SSH + journalctl using shared allowlisted command builder.
 * Streams output chunks via context.onChunk for real-time feedback.
 *
 * @param input - Validated tool input
 * @param context - Tool execution context (sessionId, toolCallId, abort signal, chunk callback)
 * @returns Tool result with output or error
 */
async function executeSshJournalQuery(
  input: SshJournalQueryInput,
  context: ToolContext,
  spawnProcess: typeof spawn = spawn,
): Promise<ToolResult> {
  const { sessionId, toolCallId, signal, onChunk } = context

  // Build allowlisted command
  const controlPath = resolveSshControlPath(input)
  const command = buildSshJournalctlCommand(
    { ...input, follow: false },
    controlPath === undefined ? undefined : { controlPath },
  )
  log.info(`[agent-runtime:${sessionId}] Executing ssh_journal_query:`, {
    toolCallId,
    host: input.host,
    display: command.display,
  })

  let outputBuffer = ''
  let stderrBuffer = ''
  let outputTruncated = false
  let completion: Promise<void> = Promise.resolve()

  // Spawn SSH process (main process only, never renderer)
  const spawnSsh = () => {
    const sshProcess = spawnProcess('/usr/bin/ssh', command.args, {
      shell: false,  // Prevent command injection
      env: process.env,  // Inherit user environment (ssh-agent, HOME, etc.)
      // Prevent interactive SSH prompts from attaching to the desktop terminal
      // on POSIX without changing Windows child-process behaviour.
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    // Stream stdout chunks
    const stdoutChunks = new Promise<void>((resolve) => {
      const stdoutDecoder = new StringDecoder('utf8')
      const handleStdoutChunk = (chunk: string): void => {
        if (chunk.length === 0) return
        if (outputBuffer.length + chunk.length > MAX_TOOL_OUTPUT) {
          outputTruncated = true
        }
        outputBuffer = appendBoundedOutput(outputBuffer, chunk, MAX_TOOL_OUTPUT)

        // Stream chunk to renderer (truncated if needed)
        if (chunk.length > 1000) {
          onChunk(chunk.slice(0, 1000) + '...[truncated]')
        } else {
          onChunk(chunk)
        }
      }
      sshProcess.stdout.on('data', (data: Buffer | string) => {
        handleStdoutChunk(typeof data === 'string' ? data : stdoutDecoder.write(data))
      })

      sshProcess.stdout.on('end', () => {
        handleStdoutChunk(stdoutDecoder.end())
        resolve()
      })
    })

    // Capture stderr
    const stderrChunks = new Promise<void>((resolve) => {
      const stderrDecoder = new StringDecoder('utf8')
      const handleStderrChunk = (chunk: string): void => {
        if (chunk.length === 0) return
        stderrBuffer = appendBoundedOutput(stderrBuffer, chunk, MAX_TOOL_OUTPUT)
      }
      sshProcess.stderr.on('data', (data: Buffer | string) => {
        handleStderrChunk(typeof data === 'string' ? data : stderrDecoder.write(data))
      })

      sshProcess.stderr.on('end', () => {
        handleStderrChunk(stderrDecoder.end())
        resolve()
      })
    })

    const exited = new Promise<void>((resolve, reject) => {
      sshProcess.on('exit', (code) => {
        if (code === 0) {
          resolve()
          return
        }
        const classification = classifySshError(stderrBuffer)
        if (classification.level === 'warning') {
          log.warn(`[agent-runtime:${sessionId}] Non-fatal warning:`, classification.message)
          resolve()
        } else {
          reject(new Error(classification.message))
        }
      })

      sshProcess.on('error', (err) => {
        reject(new Error(`Failed to spawn SSH: ${err.message}`))
      })
    })

    completion = Promise.all([exited, stdoutChunks, stderrChunks]).then(() => undefined)
    // Rejections are consumed by the effect below or discarded after interruption.
    completion.catch(() => undefined)
    return sshProcess
  }

  // The scope finalizer terminates the ssh process tree and waits for it to
  // exit, so timeout and cancellation only complete once ssh is gone.
  const query = Effect.scoped(
    Effect.gen(function* () {
      yield* acquireChildProcess(spawnSsh)
      yield* Effect.tryPromise({
        try: () => completion,
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      })
    }),
  ).pipe(
    Effect.timeoutFail({
      duration: SSH_JOURNAL_QUERY_TIMEOUT_MS,
      onTimeout: () => new OrchestrationError('timeout', SSH_JOURNAL_QUERY_OPERATION),
    }),
  )

  // runPromiseExit resolves after interruption finalizers, i.e. after ssh exited.
  // Effect never removes its abort listener, so give it a per-call signal
  // instead of the long-lived session signal.
  let exit: Exit.Exit<void, Error> | undefined
  if (!signal.aborted) {
    const callAbort = new AbortController()
    const forwardAbort = (): void => { callAbort.abort(signal.reason) }
    signal.addEventListener('abort', forwardAbort, { once: true })
    try {
      exit = await Effect.runPromiseExit(query, { signal: callAbort.signal })
    } finally {
      signal.removeEventListener('abort', forwardAbort)
    }
  }

  if (exit === undefined || Exit.isFailure(exit)) {
    let message = 'Unknown error'
    const failure = exit === undefined ? Option.none() : Cause.failureOption(exit.cause)
    if (signal.aborted) {
      message = new OrchestrationError('cancelled', SSH_JOURNAL_QUERY_OPERATION).message
    } else if (Option.isSome(failure)) {
      message = failure.value.message
    }

    log.error(`[agent-runtime:${sessionId}] ssh_journal_query failed:`, message)
    return { error: message }
  }

  let finalOutput = outputBuffer
  let artifactId: string | undefined

  if (outputTruncated) {
    artifactId = `ssh-journal-${sessionId}-${toolCallId}-${String(Date.now())}`
    log.info(`[agent-runtime:${sessionId}] Output truncated (${String(MAX_TOOL_OUTPUT)} chars retained), artifact:`, artifactId)
    finalOutput = outputBuffer.slice(0, MAX_TOOL_OUTPUT) + `\n\n...[truncated, see artifact ${artifactId}]`
  }

  return {
    output: finalOutput,
    artifactId,
  }
}

/**
 * Tool definition for ssh_journal_query.
 *
 * Registers the tool with the agent runtime, providing:
 * - Name and description for LLM consumption
 * - Zod schema for input validation
 * - Executor function for tool logic
 */
export const sshJournalQueryTool: ToolDefinition<SshJournalQueryInput> = {
  name: 'ssh_journal_query',

  description: `Query remote systemd journals via SSH. Returns log entries from Linux servers.

Parameters MUST be passed as top-level fields, NOT wrapped in an input string.
Example: { "host": "192.168.1.10", "username": "ubuntu", "since": "1 hour ago" }

Important notes:
- Requires SSH key access (uses system SSH identity)
- Limited journal access may require user to be in adm or systemd-journal group
- Connection timeouts may indicate VPN/firewall issues
- Output is truncated at 50k characters for context safety`,

  inputSchema: sshJournalQuerySchema,

  async execute(input: SshJournalQueryInput, context: ToolContext): Promise<ToolResult> {
    return executeSshJournalQuery(input, context)
  },
}

export function createSshJournalQueryTool(
  spawnProcess: typeof spawn,
): ToolDefinition<SshJournalQueryInput> {
  return {
    ...sshJournalQueryTool,
    execute: (input, context) => executeSshJournalQuery(input, context, spawnProcess),
  }
}
