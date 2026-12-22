import { describe, expect, it } from 'vitest'

import { DesktopShutdownCoordinator } from '../../main/platform/app/electron/shutdown-coordinator'

describe('DesktopShutdownCoordinator', () => {
  it('stops runbooks while the database is still open and quits only once it is closed, even when a cleanup fails', async () => {
    let databaseOpen = true
    let quitPrevented = false
    let runbookResultSaved = false
    const coordinator = new DesktopShutdownCoordinator({
      stopUpdater: () => undefined,
      destroyAgentRuntime: () => undefined,
      destroyCodingAgents: () => { throw new Error('CLI subprocess cleanup failed') },
      closeSentry: () => undefined,
      destroyRunbookExecution: async () => {
        await new Promise((resolve) => setTimeout(resolve, 5))
        runbookResultSaved = databaseOpen
      },
      stopErrorSourceSync: () => undefined,
      closeDatabase: async () => {
        await new Promise((resolve) => setTimeout(resolve, 5))
        databaseOpen = false
      },
    })

    const databaseOpenAtQuit = await new Promise<boolean>((resolve) => {
      coordinator.handleBeforeQuit(
        { preventDefault: () => { quitPrevented = true } },
        () => { resolve(databaseOpen) },
      )
    })

    expect(quitPrevented).toBe(true)
    expect(runbookResultSaved).toBe(true)
    expect(databaseOpenAtQuit).toBe(false)
  })
})
