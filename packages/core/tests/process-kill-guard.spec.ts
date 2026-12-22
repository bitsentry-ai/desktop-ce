import { describe, expect, it } from 'vitest'
import { guardProcessKill, takeRefusedProcessKills } from './setup/process-kill-guard'

function fakeOs() {
  const delivered: Array<[pid: number, signal: string | number | undefined]> = []
  const kill: typeof process.kill = (pid, signal) => {
    delivered.push([pid, signal])
    return true
  }
  return { kill, delivered }
}

describe('process.kill test guard', () => {
  it.each([-1, 0, 1, -0, Number.NaN])('refuses PID %s and sends no signal', (pid) => {
    const os = fakeOs()
    const kill = guardProcessKill(os.kill)

    expect(() => kill(pid, 'SIGTERM')).toThrow(/Refused process\.kill/)
    expect(os.delivered).toEqual([])
  })

  it('passes other PIDs through', () => {
    const os = fakeOs()
    const kill = guardProcessKill(os.kill)

    kill(-900_000, 'SIGTERM')

    expect(os.delivered).toEqual([[-900_000, 'SIGTERM']])
  })

  it('is installed on process.kill and records refusals that code swallows', () => {
    // Signal 0 only probes, so this stays harmless even without the guard.
    try {
      process.kill(-1, 0)
    } catch {
      // Swallowed on purpose, like a production group probe.
    }

    // Taking the record keeps the global afterEach from failing this test.
    expect(takeRefusedProcessKills()).toEqual([expect.stringMatching(/^Refused process\.kill\(-1, 0\)/)])
  })
})
