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

    await expect(result).resolves.toEqual({ output: 'Command completed with no output.' })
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

  async function runTimedOutShell() {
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
      { command: `command-${randomUUID()}`, timeoutMs: 10 },
      context(),
    )

    return { child, groupKill, groupTerminated, result }
  }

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
})
