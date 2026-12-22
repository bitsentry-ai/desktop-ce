import { spawn } from 'child_process'
import type { ChildProcessByStdio } from 'child_process'
import type { Readable } from 'stream'
import { StringDecoder } from 'node:string_decoder'
import { z } from 'zod'
import type { ToolContext, ToolDefinition, ToolResult } from '../types'
import {
  OrchestrationError,
  runOrchestratedOperation,
} from '../shared/effect-orchestration'
import { terminateProcessTree } from '../shared/local-process'

const CLI_WRAPPER_NODE_PATH_ENV = 'BITSENTRY_CLI_WRAPPER_NODE_PATH'
const STRIPPED_SECRET_ENV_KEYS = new Set([
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_FOUNDRY_API_KEY',
  'OPENAI_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GROQ_API_KEY',
  'OPENROUTER_API_KEY',
  'KILOCODE_API_KEY',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'SENTRY_DSN',
  'SENTRY_AUTH_TOKEN',
  'POSTHOG_API_KEY',
  'BITSENTRY_HOST_MCP_TOKEN',
  'BITSENTRY_SENTRY_DSN',
  'BITSENTRY_POSTHOG_KEY',
  'BITSENTRY_TOKEN',
  'WORKOS_BACKEND_API_KEY',
])
const STRIPPED_SECRET_ENV_PATTERNS = [
  /^BITSENTRY_.*(?:TOKEN|SECRET|KEY|PASSWORD|CREDENTIAL|DSN)$/i,
]
const log = console
type ShellChildProcess = ChildProcessByStdio<null, Readable, Readable>

const executeShellCommandSchema = z.object({
  command: z.string().min(1),
  timeoutMs: z.number().int().positive().max(300000).nullable().optional(),
  maxOutputBytes: z.number().int().positive().max(1_000_000).optional(),
  treatTimeoutAsSuccess: z.boolean().optional(),
  treatMaxOutputAsSuccess: z.boolean().optional(),
  terminateOnMaxOutput: z.boolean().optional(),
  includeOutputLimitNote: z.boolean().optional(),
})

type ExecuteShellCommandInput = z.infer<typeof executeShellCommandSchema>

interface ShellExecutionState {
  outputBuffer: string
  stderrBuffer: string
  exitCode: number | null
  timedOut: boolean
  outputLimitReached: boolean
  stdoutTrimmed: boolean
  stderrTrimmed: boolean
  forcedTermination: boolean
  childExited: boolean
  termination: Promise<unknown> | null
}

function resolveTimeoutMs(value: number | null | undefined): number | null {
  if (value === null) {
    return null
  }

  return value ?? 30_000
}

function isStrippedSecretEnvKey(key: string): boolean {
  const upper = key.toUpperCase()
  if (STRIPPED_SECRET_ENV_KEYS.has(upper)) {
    return true
  }

  return STRIPPED_SECRET_ENV_PATTERNS.some((pattern) => pattern.test(upper))
}

function createChildEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const childEnv: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(baseEnv)) {
    if (key === 'ELECTRON_RUN_AS_NODE' || isStrippedSecretEnvKey(key)) {
      continue
    }
    childEnv[key] = value
  }

  const wrapperNodePath = childEnv[CLI_WRAPPER_NODE_PATH_ENV]
  if (
    typeof wrapperNodePath === 'string' &&
    wrapperNodePath.length > 0 &&
    childEnv.NODE_PATH === wrapperNodePath
  ) {
    delete childEnv.NODE_PATH
  }

  return { ...childEnv, CI: '1' }
}

function trimToLimit(value: string, maxOutputBytes: number): string {
  if (value.length <= maxOutputBytes) {
    return value
  }

  return value.slice(value.length - maxOutputBytes)
}

function terminateChildProcess(
  child: ShellChildProcess,
  state: ShellExecutionState,
): void {
  // The shell may have exited while a backgrounded descendant (`sleep 600 &`)
  // still holds its pipes, so the group is terminated regardless; the
  // termination probes group liveness itself.
  if (state.forcedTermination) {
    return
  }

  state.forcedTermination = true
  state.termination = terminateProcessTree(child)
}

function appendOutputChunk(input: {
  chunk: string
  stream: 'stdout' | 'stderr'
  state: ShellExecutionState
  maxOutputBytes: number
}): void {
  const { chunk, stream, state, maxOutputBytes } = input
  if (state.outputBuffer.length + state.stderrBuffer.length + chunk.length > maxOutputBytes) {
    state.outputLimitReached = true
  }
  if (stream === 'stdout') {
    if (state.outputBuffer.length + chunk.length > maxOutputBytes) {
      state.stdoutTrimmed = true
    }
    state.outputBuffer = trimToLimit(state.outputBuffer + chunk, maxOutputBytes)
    return
  }

  if (state.stderrBuffer.length + chunk.length > maxOutputBytes) {
    state.stderrTrimmed = true
  }
  state.stderrBuffer = trimToLimit(state.stderrBuffer + chunk, maxOutputBytes)
}

function wasReturnedOutputTruncated(
  state: ShellExecutionState,
  terminateOnMaxOutput: boolean,
): boolean {
  if (terminateOnMaxOutput) {
    return state.outputLimitReached
  }
  if (state.outputBuffer.length > 0) {
    return state.stdoutTrimmed
  }
  return state.stderrTrimmed
}

function createOutputListener(input: {
  child: ShellChildProcess
  stream: 'stdout' | 'stderr'
  state: ShellExecutionState
  maxOutputBytes: number
  terminateOnMaxOutput: boolean
  sessionId: string
  toolCallId: string
  onChunk: ToolContext['onChunk']
  terminateChild: () => void
}): Promise<void> {
  return new Promise<void>((resolve) => {
    let stream = input.child.stdout
    if (input.stream === 'stderr') {
      stream = input.child.stderr
    }
    const decoder = new StringDecoder('utf8')
    const handleChunk = (chunk: string): void => {
      if (chunk.length === 0) return
      appendOutputChunk({
        chunk,
        stream: input.stream,
        state: input.state,
        maxOutputBytes: input.maxOutputBytes,
      })
      input.onChunk(chunk, input.stream)
      if (input.terminateOnMaxOutput && input.state.outputLimitReached) {
        log.warn(`[agent-runtime:${input.sessionId}] Shell command output limit reached`, {
          toolCallId: input.toolCallId,
          maxOutputBytes: input.maxOutputBytes,
        })
        input.terminateChild()
      }
    }
    stream.on('data', (data: Buffer | string) => {
      handleChunk(typeof data === 'string' ? data : decoder.write(data))
    })
    stream.on('end', () => {
      handleChunk(decoder.end())
      resolve()
    })
  })
}

function errorOutputForExit(stderrBuffer: string, code: number | null): string {
  const trimmed = stderrBuffer.trim()
  if (trimmed.length > 0) {
    return trimmed
  }

  if (code === null) {
    return 'Command exited with code unknown'
  }

  return `Command exited with code ${String(code)}`
}

function optionalOutput(value: string): string | undefined {
  if (value.length > 0) {
    return value
  }

  return undefined
}

function waitForShellChildExit(
  child: ChildProcessByStdio<null, Readable, Readable>,
  state: ShellExecutionState,
  maxOutputBytes: number,
  terminateOnMaxOutput: boolean,
  treatMaxOutputAsSuccess: boolean,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    child.on('exit', (code) => {
      state.exitCode = code
      if (code !== 0 && !state.forcedTermination) {
        reject(new Error(errorOutputForExit(state.stderrBuffer, code)))
        return
      }
      if (state.outputLimitReached) {
        if (!terminateOnMaxOutput || treatMaxOutputAsSuccess) {
          resolve()
          return
        }
        reject(new Error(`Command output exceeded ${String(maxOutputBytes)} bytes`))
        return
      }
      if (code === 0) {
        resolve()
        return
      }
      reject(new Error(errorOutputForExit(state.stderrBuffer, code)))
    })

    child.on('error', (error) => {
      reject(new Error(`Failed to spawn command: ${error.message}`))
    })
  })
}

function buildShellSuccessResult(
  state: ShellExecutionState,
  timeoutMs: number | null,
  maxOutputBytes: number,
  terminateOnMaxOutput: boolean,
  includeOutputLimitNote: boolean,
  emptyFallback: string,
): ToolResult {
  const outputTruncated = wasReturnedOutputTruncated(state, terminateOnMaxOutput)
  const output = thisCommandOutput(
    state.outputBuffer,
    state.stderrBuffer,
    state.timedOut,
    outputTruncated,
    timeoutMs,
    maxOutputBytes,
    terminateOnMaxOutput,
    includeOutputLimitNote,
  )
  const exitCode = state.exitCode ?? undefined
  return {
    output: optionalOutput(output) ?? emptyFallback,
    ...(exitCode === undefined ? {} : { exitCode }),
    ...(outputTruncated ? { outputTruncated: true, maxOutputBytes } : {}),
  }
}

async function executeShellCommand(
  input: ExecuteShellCommandInput,
  context: ToolContext,
  spawnProcess: typeof spawn = spawn,
): Promise<ToolResult> {
  const { sessionId, toolCallId, signal, onChunk } = context
  const timeoutMs = resolveTimeoutMs(input.timeoutMs)
  const maxOutputBytes = input.maxOutputBytes ?? 100_000
  const terminateOnMaxOutput = input.terminateOnMaxOutput ?? true
  const includeOutputLimitNote = input.includeOutputLimitNote ?? true
  const childEnv = createChildEnv()

  const child = spawnProcess(input.command, {
    shell: true,
    env: childEnv,
    // A new POSIX session keeps /dev/tty prompts from attaching to the
    // desktop process terminal. Windows retains direct-child semantics.
    detached: process.platform !== 'win32',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  const state: ShellExecutionState = {
    outputBuffer: '',
    stderrBuffer: '',
    exitCode: null,
    timedOut: false,
    outputLimitReached: false,
    stdoutTrimmed: false,
    stderrTrimmed: false,
    forcedTermination: false,
    childExited: false,
    termination: null,
  }
  child.once('exit', () => { state.childExited = true })

  const terminateChild = (): void => {
    terminateChildProcess(child, state)
  }

  const stdoutDone = createOutputListener({
    child,
    stream: 'stdout',
    state,
    maxOutputBytes,
    terminateOnMaxOutput,
    sessionId,
    toolCallId,
    onChunk,
    terminateChild,
  })
  const stderrDone = createOutputListener({
    child,
    stream: 'stderr',
    state,
    maxOutputBytes,
    terminateOnMaxOutput,
    sessionId,
    toolCallId,
    onChunk,
    terminateChild,
  })

  try {
    await runOrchestratedOperation({
      operation: 'Shell command',
      signal,
      timeoutMs,
      execute: async (executionSignal) => {
        const abortHandler = () => {
          log.info(`[agent-runtime:${sessionId}] Killing shell command via abort`, {
            toolCallId,
          })
          terminateChild()
        }

        if (executionSignal.aborted) {
          abortHandler()
          throw new Error('Tool execution cancelled')
        }

        executionSignal.addEventListener('abort', abortHandler, { once: true })
        try {
          await Promise.all([
            waitForShellChildExit(
              child,
              state,
              maxOutputBytes,
              terminateOnMaxOutput,
              input.treatMaxOutputAsSuccess === true,
            ),
            stdoutDone,
            stderrDone,
          ])
        } finally {
          executionSignal.removeEventListener('abort', abortHandler)
        }
      },
    })

    return buildShellSuccessResult(
      state,
      timeoutMs,
      maxOutputBytes,
      terminateOnMaxOutput,
      includeOutputLimitNote,
      'Command completed with no output.',
    )
  } catch (error) {
    if (error instanceof OrchestrationError && error.kind === 'timeout') {
      state.timedOut = true
      log.warn(`[agent-runtime:${sessionId}] Shell command timed out`, {
        toolCallId,
        timeoutMs,
      })
      if (input.treatTimeoutAsSuccess === true) {
        return buildShellSuccessResult(
          state,
          timeoutMs,
          maxOutputBytes,
          terminateOnMaxOutput,
          includeOutputLimitNote,
          'Command timed out with no output.',
        )
      }
    }

    const outputTruncated = wasReturnedOutputTruncated(state, terminateOnMaxOutput)
    const output = thisCommandOutput(
      state.outputBuffer,
      state.stderrBuffer,
      state.timedOut,
      outputTruncated,
      timeoutMs,
      maxOutputBytes,
      terminateOnMaxOutput,
      includeOutputLimitNote,
    )
    let errorMessage = 'Unknown shell execution error'
    if (error instanceof Error) {
      errorMessage = error.message
    }

    const exitCode = state.exitCode ?? undefined
    return {
      error: errorMessage,
      output: optionalOutput(output),
      ...(exitCode === undefined ? {} : { exitCode }),
      ...(outputTruncated ? { outputTruncated: true, maxOutputBytes } : {}),
    }
  } finally {
    // Safety net for a still-running shell only: after a normal exit with
    // closed pipes, anything it deliberately backgrounded is left alone.
    if (!state.childExited) {
      terminateChild()
    }
    await state.termination
  }
}

function thisCommandOutput(
  stdout: string,
  stderr: string,
  timedOut: boolean,
  outputLimitReached: boolean,
  timeoutMs: number | null,
  maxOutputBytes: number,
  terminateOnMaxOutput: boolean,
  includeOutputLimitNote: boolean,
): string {
  let base = stdout
  if (base.length === 0) {
    base = stderr
  }
  const notes: string[] = []

  if (timedOut && typeof timeoutMs === 'number') {
    notes.push(shellTimeoutNote(timeoutMs))
  }

  if (outputLimitReached && includeOutputLimitNote) {
    notes.push(outputLimitNote(terminateOnMaxOutput, maxOutputBytes))
  }

  if (notes.length === 0) {
    return base
  }

  return [base, ...notes].filter((part) => part.length > 0).join('\n')
}

export function shellTimeoutNote(timeoutMs: number): string {
  return `[BitSentry stopped this command after ${String(timeoutMs)}ms to avoid a hung runbook.]`
}

function outputLimitNote(
  terminateOnMaxOutput: boolean,
  maxOutputBytes: number,
): string {
  if (terminateOnMaxOutput) {
    return `[BitSentry stopped this command after capturing ${String(maxOutputBytes)} bytes of output.]`
  }

  return `[BitSentry kept only the most recent ${String(maxOutputBytes)} bytes of output.]`
}

export const executeShellCommandTool: ToolDefinition<ExecuteShellCommandInput> = {
  name: 'execute_shell_command',
  description: 'Execute a local shell command in the desktop main process.',
  inputSchema: executeShellCommandSchema,
  execute: executeShellCommand,
}

export function createExecuteShellCommandTool(
  spawnProcess: typeof spawn,
): ToolDefinition<ExecuteShellCommandInput> {
  return {
    ...executeShellCommandTool,
    execute: (input, context) => executeShellCommand(input, context, spawnProcess),
  }
}
