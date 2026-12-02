import { expect, it, vi } from 'vitest'
import { ipcInvoke } from '@bitsentry-ce/components/desktop/DesktopIpcRuntime'

it('loads the runbook library when a stored runbook has no idle timeout', async () => {
  const stored = {
    description: '',
    actions: [],
    revisionNumber: 1,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
  }
  const library = [
    { ...stored, id: 'first', title: 'Check logs', idleTimeout: undefined },
    { ...stored, id: 'second', title: 'Check disk' },
  ]
  type Response = { id: number; result: { data: typeof library } }
  let reply: (response: Response) => void
  vi.stubGlobal('electronTRPC', {
    onMessage(callback: typeof reply) {
      reply = callback
    },
    sendMessage({ operation }: { operation: { id: number } }) {
      queueMicrotask(() => reply(structuredClone({ id: operation.id, result: { data: library } })))
    },
  })
  try {
    await expect(ipcInvoke('runbooks:list', {})).resolves.toStrictEqual(library)
  } finally {
    vi.unstubAllGlobals()
  }
})
