import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'

import { RunbookExecutionService } from '../src/features/runbooks/desktop-runbook-execution.service'
import type { RunbookActionRecord } from '../src/features/runbooks/desktop-runbook.types'

const SECRET = 'Qz7-first-half-Xw9-second-tail'
const pause = () => new Promise((resolve) => { setTimeout(resolve, 300) })

/** Runs one step with the secret and returns its final output and every output that a person could see. */
async function runStep(action: Partial<RunbookActionRecord>, localAi?: unknown) {
  const seen: string[] = []
  const runbook = {
    id: randomUUID(),
    title: 'Live output',
    description: '',
    revisionNumber: 1,
    actions: [{ id: 'step', title: 'Step', parameters: [{ id: 'p', key: 'token', secure: true }], ...action }],
  }
  const resultStore = {
    createRunbookResultSession: async () => {},
    applyExecutionSnapshotEvent: async () => 'accepted',
    completeExecutionControl: async () => {},
    touchExecutionHeartbeat: async () => {},
    isExecutionCancellationRequested: async () => false,
  }
  const service = new RunbookExecutionService(
    { getRunbookOrThrow: async () => runbook } as never,
    { loadResolvedGlobals: async () => ({ definitions: [], values: {} }) } as never,
    {} as never, {} as never, resultStore as never, () => null, { edition: 'ce' }, localAi as never, {} as never,
  )
  const finished = new Promise<string | undefined>((resolve) => {
    service.subscribe(({ execution }) => {
      const step = execution.steps[0]
      seen.push(`${step?.output ?? ''}${step?.error ?? ''}`)
      if (execution.status !== 'running') resolve(step?.output)
    })
  })
  await service.start(runbook.id, { parameterValues: { token: SECRET } })
  const output = await finished
  await service.destroy()
  return { output, seen }
}

function expectNoSecretPart(seen: string[]): void {
  expect(seen.filter((output) => output.includes('Qz7-') || output.includes('tail'))).toEqual([])
}

const nodeStep = (script: string) => ({ type: 'shell' as const, command: `node -e "const secret = '{{token}}'; ${script}"` })

describe('secrets in live runbook output', () => {
  it('waits for the rest of a secret, also when the error output prints in between', async () => {
    const { output, seen } = await runStep(nodeStep(`
      process.stdout.write('token=' + secret.slice(0, 8));
      setTimeout(() => process.stderr.write('note '), 300);
      setTimeout(() => process.stdout.write(secret.slice(8) + ' done'), 700)`))

    expectNoSecretPart(seen)
    expect(seen).toContain('token=')
    expect(seen).toContain('token=note ')
    expect(output).toBe('token=[secure:token] done')
  })

  it('hides the piece of a secret that the output limit or an early stop leaves', async () => {
    const limited = await runStep(nodeStep(`process.stdout.write(secret + 'y'.repeat(49990))`))
    const failed = await runStep(nodeStep(`process.stderr.write(secret + 'y'.repeat(49950) + '\\n'.repeat(40)); process.exitCode = 3`))
    const blank = await runStep(nodeStep(`process.stderr.write(secret + ' '.repeat(50001)); process.exitCode = 3`))
    const stopped = await runStep(nodeStep(`process.stdout.write('token=' + secret.slice(0, 12)); process.exitCode = 3`))

    expectNoSecretPart([...limited.seen, ...failed.seen, ...blank.seen, ...stopped.seen])
    expect(stopped.output).toBe('token=[secure]')
    expect(blank.seen.at(-1)).toContain('Command exited with code 3')
  })

  it('waits for the rest of a secret in the answer of an AI step', async () => {
    const { output, seen } = await runStep({ type: 'llm', prompt: 'repeat', llmProviderKey: 'codex' }, {
      isLocalProvider: () => true,
      isReady: () => true,
      execute: async (...args: unknown[]) => {
        const onDelta = args[3] as (delta: { type: string; text: string }) => void
        for (const text of ['key: ', SECRET.slice(0, 8), `${SECRET.slice(8)} ok`]) {
          onDelta({ type: 'text', text })
          await pause()
        }
        return { output: '', exitCode: 0 }
      },
    })

    expectNoSecretPart(seen)
    expect(output).toBe('key: [secure:token] ok')
  })
})
