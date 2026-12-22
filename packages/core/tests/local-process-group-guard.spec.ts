import { ChildProcess } from 'node:child_process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { terminateProcessTree } from '../src/features/agent-runtime/shared/local-process'

function fakeChild(pid: number | undefined) {
  const child = new ChildProcess()
  Object.defineProperty(child, 'pid', { value: pid })
  child.kill = (signal) => {
    if (typeof signal === 'string') {
      Object.defineProperty(child, 'signalCode', { value: signal, configurable: true })
    }
    return true
  }
  return child
}

function recordSentSignals() {
  const sent: Array<[pid: number, signal: string | number | undefined]> = []
  vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
    sent.push([pid, signal])
    return true
  })
  return sent
}

const fast = { graceMs: 0, forceKillWaitMs: 0 }

describe.skipIf(process.platform === 'win32')('terminateProcessTree PID guard', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it.each([1, 0, -1, Number.NaN, 2.5])('signals only the direct child for unsafe PID %s', async (pid) => {
    const sent = recordSentSignals()
    const child = fakeChild(pid)

    await terminateProcessTree(child, fast)

    expect(sent).toEqual([])
    expect(child.signalCode).toBe('SIGTERM')
  })

  it('never signals its own process group', async () => {
    const sent = recordSentSignals()
    const child = fakeChild(process.pid)

    await terminateProcessTree(child, fast)

    expect(sent).toEqual([])
    expect(child.signalCode).toBe('SIGTERM')
  })

  it('signals the process group of a detached child', async () => {
    const sent = recordSentSignals()
    const child = fakeChild(900_000)

    await terminateProcessTree(child, fast)

    expect(sent).toContainEqual([-900_000, 'SIGTERM'])
    expect(child.signalCode).toBeNull()
  })
})
