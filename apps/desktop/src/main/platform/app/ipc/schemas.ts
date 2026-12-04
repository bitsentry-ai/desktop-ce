import { createDesktopAppIpcPayloadValidator } from '@bitsentry-ce/core/features/desktop/desktop-ipc'

export const validateIpcPayload = createDesktopAppIpcPayloadValidator({
  edition: 'ce',
  importFromFileOptionsRequired: true,
})
