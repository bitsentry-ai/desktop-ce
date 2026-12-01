import { describe, expect, it } from 'vitest'

import { DESKTOP_RPC_CHANNELS } from '@bitsentry-ce/core/features/desktop/desktop-ipc'
import { validateIpcPayload } from '../main/platform/app/ipc/schemas'

describe('desktop IPC schema parity', () => {
  it('derives one payload schema for every router channel', () => {
    expect([...validateIpcPayload.schemas.keys()].sort()).toEqual(
      [...DESKTOP_RPC_CHANNELS].sort(),
    )
  })

  it('rejects a null payload on every registered channel', () => {
    for (const channel of DESKTOP_RPC_CHANNELS) {
      expect(() => validateIpcPayload(channel, null), channel).toThrow()
    }
  })
})
