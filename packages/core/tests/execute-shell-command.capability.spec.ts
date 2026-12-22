import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import type { ChildProcess } from 'node:child_process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createExecuteShellCommandTool } from '../src/features/agent-runtime/capabilities/execute-shell-command.capability'

const spawnMock = vi.fn()
const executeShellCommandTool = createExecuteShellCommandTool(spawnMock)

type SpawnedShell = EventEmitter & {
  pid: number
  exitCode: number | null
  signalCode: NodeJS.Signals | null
  stdout: PassThrough
  stderr: PassThrough
  kill: ReturnType<typeof vi.fn>
}

// High fake PIDs, and process.kill is always mocked: a fake PID of 1 once
// reached process.kill(-1, 'SIGTERM') and signalled every user process.
let nextMockPid = 900_000

function createSpawnedShell(): SpawnedShell {
  const child = new EventEmitter() as SpawnedShell
  child.pid = nextMockPid++
  child.exitCode = null
  child.signalCode = null
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.kill = vi.fn(() => true)
  return child
}

function context(signal = new AbortController().signal) {
  return {
    sessionId: randomUUID(),
    toolCallId: randomUUID(),
    signal,
    onChunk: vi.fn(),
  }
}

function exitChild(child: SpawnedShell, code: number, signal: NodeJS.Signals | null): void {
  child.exitCode = code
  child.signalCode = signal
  child.emit('exit', code, signal)
  child.stdout.end()
  child.stderr.end()
}

describe('executeShellCommandTool', () => {
  beforeEach(() => {
    vi.spyOn(process, 'kill').mockImplementation(() => true)
  })

  afterEach(() => {
    spawnMock.mockReset()
    vi.restoreAllMocks()
  })

  it('starts shell commands detached with a non-interactive environment', async () => {
    const child = createSpawnedShell()
    const command = `command-${randomUUID()}`
    spawnMock.mockReturnValue(child as ChildProcess)

    const result = executeShellCommandTool.execute({ command }, context())
    queueMicrotask(() => exitChild(child, 0, null))

    await expect(result).resolves.toEqual({
      output: 'Command completed with no output.',
      exitCode: 0,
    })
    expect(spawnMock).toHaveBeenCalledWith(command, expect.objectContaining({
      shell: true,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: expect.objectContaining({ CI: '1' }),
    }))
  })

  async function runAbortedShell() {
    const child = createSpawnedShell()
    const controller = new AbortController()
    spawnMock.mockReturnValue(child as ChildProcess)
    const groupKill = vi.spyOn(process, 'kill').mockImplementation(((pid: number) => {
      if (pid === -child.pid) setImmediate(() => exitChild(child, 143, 'SIGTERM'))
      return true
    }) as typeof process.kill)

    const result = executeShellCommandTool.execute({ command: `command-${randomUUID()}` }, context(controller.signal))
    await new Promise((resolve) => setImmediate(resolve))
    controller.abort()

    return { child, groupKill, result: await result }
  }

  async function runTimedOutShell(includeOutputLimitNote?: boolean) {
    const child = createSpawnedShell()
    let groupTerminated = false
    spawnMock.mockReturnValue(child as ChildProcess)
    const groupKill = vi.spyOn(process, 'kill').mockImplementation(((pid: number) => {
      if (pid === -child.pid) {
        groupTerminated = true
        setImmediate(() => exitChild(child, 143, 'SIGTERM'))
      }
      return true
    }) as typeof process.kill)

    const result = await executeShellCommandTool.execute(
      { command: `command-${randomUUID()}`, timeoutMs: 10, includeOutputLimitNote },
      context(),
    )

    return { child, groupKill, groupTerminated, result }
  }

  it('puts no note behind the output of a timed out command when the caller asks for none', async () => {
    const { result } = await runTimedOutShell(false)

    expect(result).toMatchObject({ error: 'Shell command timed out', output: undefined })
  })

  it.skipIf(process.platform !== 'win32')('terminates an active Windows shell when execution is aborted', async () => {
    const { child, result } = await runAbortedShell()

    expect(result).toMatchObject({ error: expect.stringContaining('cancelled') })
    expect(child.kill).toHaveBeenCalledWith('SIGTERM')
  })

  it.skipIf(process.platform === 'win32')('terminates the full POSIX group when an active shell execution is aborted', async () => {
    const { groupKill, child, result } = await runAbortedShell()

    expect(result).toMatchObject({ error: expect.stringContaining('cancelled') })
    expect(groupKill).toHaveBeenCalledWith(-child.pid, 'SIGTERM')
  })

  it.skipIf(process.platform !== 'win32')('times out a never-exiting Windows child and reports timeout output', async () => {
    const { child, result } = await runTimedOutShell()

    expect(result).toMatchObject({
      error: 'Shell command timed out',
      output: expect.stringContaining('stopped this command after 10ms'),
    })
    expect(child.kill).toHaveBeenCalledWith('SIGTERM')
  })

  it.skipIf(process.platform === 'win32')('times out a never-exiting POSIX child, removes its process group, and reports timeout output', async () => {
    const { child, groupKill, groupTerminated, result } = await runTimedOutShell()

    expect(result).toMatchObject({
      error: 'Shell command timed out',
      output: expect.stringContaining('stopped this command after 10ms'),
    })
    expect(groupKill).toHaveBeenCalledWith(-child.pid, 'SIGTERM')
    expect(groupTerminated).toBe(true)
  })

  it('fails with the real exit code when output exceeds maxOutputBytes and terminateOnMaxOutput is false', async () => {
    const child = createSpawnedShell()
    spawnMock.mockReturnValue(child as ChildProcess)

    const resultPromise = executeShellCommandTool.execute(
      {
        command: 'noisy-failing-command',
        maxOutputBytes: 100,
        terminateOnMaxOutput: false,
        treatMaxOutputAsSuccess: true,
      },
      context(),
    )

    queueMicrotask(() => {
      child.stdout.write('x'.repeat(250))
      child.stderr.write('fatal error after lots of output')
      exitChild(child, 2, null)
    })

    const result = await resultPromise
    expect(result.error).toContain('fatal error after lots of output')
    expect(result.exitCode).toBe(2)
  })

  it('succeeds with exitCode 0 when output exceeds maxOutputBytes and command exits 0', async () => {
    const child = createSpawnedShell()
    spawnMock.mockReturnValue(child as ChildProcess)

    const resultPromise = executeShellCommandTool.execute(
      {
        command: 'noisy-ok-command',
        maxOutputBytes: 100,
        terminateOnMaxOutput: false,
        treatMaxOutputAsSuccess: true,
      },
      context(),
    )

    queueMicrotask(() => {
      child.stdout.write('y'.repeat(250))
      exitChild(child, 0, null)
    })

    const result = await resultPromise
    expect(result.error).toBeUndefined()
    expect(result.exitCode).toBe(0)
    expect(result.outputTruncated).toBe(true)
    expect(result.maxOutputBytes).toBe(100)
    expect(result.output).toContain('kept only the most recent 100 bytes of output')
    expect(result.output).not.toContain('while the command keeps running')
  })

  it('omits the English truncation trailer when includeOutputLimitNote is false while still reporting metadata', async () => {
    const child = createSpawnedShell()
    spawnMock.mockReturnValue(child as ChildProcess)

    const resultPromise = executeShellCommandTool.execute(
      {
        command: 'noisy-ok-command',
        maxOutputBytes: 100,
        terminateOnMaxOutput: false,
        treatMaxOutputAsSuccess: true,
        includeOutputLimitNote: false,
      },
      context(),
    )

    queueMicrotask(() => {
      child.stdout.write('z'.repeat(250))
      exitChild(child, 0, null)
    })

    const result = await resultPromise
    expect(result.error).toBeUndefined()
    expect(result.exitCode).toBe(0)
    expect(result.outputTruncated).toBe(true)
    expect(result.maxOutputBytes).toBe(100)
    expect(result.output).toBe('z'.repeat(100))
  })

  it('does not mark stdout as truncated when stdout and stderr exceed maxOutputBytes only when combined', async () => {
    const child = createSpawnedShell()
    spawnMock.mockReturnValue(child as ChildProcess)

    const resultPromise = executeShellCommandTool.execute(
      {
        command: 'split-stream-command',
        maxOutputBytes: 100,
        terminateOnMaxOutput: false,
        treatMaxOutputAsSuccess: true,
      },
      context(),
    )

    queueMicrotask(() => {
      child.stdout.write('a'.repeat(60))
      child.stderr.write('b'.repeat(60))
      exitChild(child, 0, null)
    })

    const result = await resultPromise
    expect(result.error).toBeUndefined()
    expect(result.exitCode).toBe(0)
    expect(result.outputTruncated).toBeUndefined()
    expect(result.maxOutputBytes).toBeUndefined()
    expect(result.output).toBe('a'.repeat(60))
  })

  it('decodes multi-byte UTF-8 characters split across chunks without replacement characters', async () => {
    const child = createSpawnedShell()
    spawnMock.mockReturnValue(child as ChildProcess)
    const rocket = Buffer.from('status: 🚀 ok', 'utf8')
    const splitAt = rocket.indexOf(0xf0) + 2

    const resultPromise = executeShellCommandTool.execute({ command: 'utf8-command' }, context())
    queueMicrotask(() => {
      child.stdout.write(rocket.subarray(0, splitAt))
      child.stdout.write(rocket.subarray(splitAt))
      exitChild(child, 0, null)
    })

    const result = await resultPromise
    expect(result.error).toBeUndefined()
    expect(result.output).toBe('status: 🚀 ok')
    expect(result.output).not.toContain('\uFFFD')
  })

  it('strips secret environment variables before spawning shell commands', async () => {
    const previousAnthropic = process.env.ANTHROPIC_API_KEY
    const previousOpenAi = process.env.OPENAI_API_KEY
    const previousMcpToken = process.env.BITSENTRY_HOST_MCP_TOKEN
    const previousSafe = process.env.BITSENTRY_SAFE_TEST_FLAG
    const previousAwsSecret = process.env.AWS_SECRET_ACCESS_KEY
    process.env.ANTHROPIC_API_KEY = 'sk-ant-secret'
    process.env.OPENAI_API_KEY = 'sk-openai-secret'
    process.env.BITSENTRY_HOST_MCP_TOKEN = 'mcp-secret'
    process.env.BITSENTRY_SAFE_TEST_FLAG = 'keep-me'
    process.env.AWS_SECRET_ACCESS_KEY = 'user-aws-secret'

    try {
      const child = createSpawnedShell()
      spawnMock.mockReturnValue(child as ChildProcess)
      const resultPromise = executeShellCommandTool.execute({ command: 'env' }, context())
      queueMicrotask(() => exitChild(child, 0, null))
      await resultPromise

      const spawnOptions = spawnMock.mock.calls[0]?.[1] as { env: Record<string, string | undefined> }
      expect(spawnOptions.env.ANTHROPIC_API_KEY).toBeUndefined()
      expect(spawnOptions.env.OPENAI_API_KEY).toBeUndefined()
      expect(spawnOptions.env.BITSENTRY_HOST_MCP_TOKEN).toBeUndefined()
      expect(spawnOptions.env.BITSENTRY_SAFE_TEST_FLAG).toBe('keep-me')
      expect(spawnOptions.env.AWS_SECRET_ACCESS_KEY).toBe('user-aws-secret')
      expect(spawnOptions.env.CI).toBe('1')
    } finally {
      if (previousAnthropic === undefined) delete process.env.ANTHROPIC_API_KEY
      else process.env.ANTHROPIC_API_KEY = previousAnthropic
      if (previousOpenAi === undefined) delete process.env.OPENAI_API_KEY
      else process.env.OPENAI_API_KEY = previousOpenAi
      if (previousMcpToken === undefined) delete process.env.BITSENTRY_HOST_MCP_TOKEN
      else process.env.BITSENTRY_HOST_MCP_TOKEN = previousMcpToken
      if (previousSafe === undefined) delete process.env.BITSENTRY_SAFE_TEST_FLAG
      else process.env.BITSENTRY_SAFE_TEST_FLAG = previousSafe
      if (previousAwsSecret === undefined) delete process.env.AWS_SECRET_ACCESS_KEY
      else process.env.AWS_SECRET_ACCESS_KEY = previousAwsSecret
    }
  })
})
