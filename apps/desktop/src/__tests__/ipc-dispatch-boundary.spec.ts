import { describe, expect, it, vi } from 'vitest'

import { DesktopIpcDispatcher, type DesktopIpcHandler } from '@bitsentry-ce/core/features/desktop/desktop-ipc'
import { jsonValueSchema } from '@bitsentry-ce/core/shared/json'
import os from 'node:os'
import path from 'node:path'

const TEST_RUNBOOK_FILE_PATH = path.join(os.tmpdir(), 'runbooks.json')
import { validateIpcPayload } from '../main/platform/app/ipc/schemas'

function createDispatcher(): DesktopIpcDispatcher {
  return new DesktopIpcDispatcher({
    logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() },
    captureException: vi.fn(),
    validatePayload: validateIpcPayload,
  })
}

describe('desktop IPC dispatch boundary', () => {
  it('accepts a valid runbook execution request and passes only the validated payload', async () => {
    const dispatcher = createDispatcher()
    const handler = vi.fn<DesktopIpcHandler>((payload) => Promise.resolve(jsonValueSchema.parse(payload)))
    dispatcher.register('runbooks:execute', handler)

    const result = await dispatcher.dispatch('runbooks:execute', {
      runbookId: 'runbook-1',
      accessLevel: 'auto-accept-edits',
    })

    expect(result).toEqual({
      runbookId: 'runbook-1',
      accessLevel: 'auto-accept-edits',
    })
    expect(handler).toHaveBeenCalledOnce()
  })

  it('rejects malformed input before it reaches an execution handler', async () => {
    const dispatcher = createDispatcher()
    const handler = vi.fn(() => Promise.resolve({ ok: true }))
    dispatcher.register('runbooks:execute', handler)

    await expect(
      dispatcher.dispatch('runbooks:execute', {
        runbookId: '',
        accessLevel: 'unrestricted',
      }),
    ).rejects.toMatchObject({
      code: 'validation_error',
      // Only the message reaches the screen, so it has to name the field.
      message: expect.stringMatching(/^runbookId: /),
    })
    expect(handler).not.toHaveBeenCalled()
  })

  it.each([
    ['agent:start', { prompt: 'Summarize the local logs.' }],
    [
      'errorSources:create',
      {
        pluginId: 'sentry',
        sourceType: 'sentry',
        name: 'Production',
        setupValues: { authToken: 'not-a-real-secret' },
      },
    ],
    [
      'dialog:showSaveDialog',
      {
        defaultFileName: 'runbooks.json',
        trustScope: 'runbooks-export',
      },
    ],
    ['runbooks:exportToFile', { ids: ['runbook-1'], filePath: TEST_RUNBOOK_FILE_PATH }],
    ['runbooks:importFromFile', { filePath: TEST_RUNBOOK_FILE_PATH, options: {} }],
    ['runbooks:cancelExecution', { executionId: '11111111-1111-4111-8111-111111111111' }],
  ] as const)(
    'passes only validated %s payloads to its high-risk handler',
    async (channel, payload) => {
      const dispatcher = createDispatcher()
      const handler = vi.fn<DesktopIpcHandler>((received) => Promise.resolve(jsonValueSchema.parse(received)))
      dispatcher.register(channel, handler)

      await expect(dispatcher.dispatch(channel, payload)).resolves.toEqual(payload)
      expect(handler).toHaveBeenCalledWith(payload)
    },
  )

  it.each([
    ['agent:start', { prompt: '' }],
    ['errorSources:create', { sourceType: 'sentry', name: '', authToken: '' }],
    ['dialog:showSaveDialog', { defaultFileName: '' }],
    ['runbooks:exportToFile', { ids: [], filePath: '' }],
    ['runbooks:importFromFile', { filePath: '', options: {} }],
    ['runbooks:cancelExecution', { executionId: 'not-a-uuid' }],
  ] as const)(
    'rejects malformed %s payloads before they reach their handler',
    async (channel, payload) => {
      const dispatcher = createDispatcher()
      const handler = vi.fn(() => Promise.resolve({ ok: true }))
      dispatcher.register(channel, handler)

      await expect(dispatcher.dispatch(channel, payload)).rejects.toMatchObject({
        code: 'validation_error',
      })
      expect(handler).not.toHaveBeenCalled()
    },
  )

  it('blocks renderer attempts to invoke an uncontracted path', async () => {
    const dispatcher = createDispatcher()

    await expect(dispatcher.dispatch('shell:run', { command: 'rm -rf /' })).rejects.toMatchObject({
      code: 'forbidden',
      message: 'Blocked RPC channel: shell:run',
    })
  })
})
