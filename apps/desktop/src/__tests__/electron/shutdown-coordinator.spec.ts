import { describe, expect, it } from 'vitest'

import {
  DesktopShutdownCoordinator,
  type DesktopShutdownActions,
} from '../../main/platform/app/electron/shutdown-coordinator'

function openAppResources() {
  const open = new Set([
    'updater',
    'agent runtime',
    'coding agents',
    'sentry',
    'runbook execution',
    'error source sync',
    'database',
  ])
  const release = (resource: string) => async () => {
    await Promise.resolve()
    open.delete(resource)
  }
  const actions: DesktopShutdownActions = {
    stopUpdater: release('updater'),
    destroyAgentRuntime: release('agent runtime'),
    destroyCodingAgents: release('coding agents'),
    closeSentry: release('sentry'),
    destroyRunbookExecution: release('runbook execution'),
    stopErrorSourceSync: release('error source sync'),
    closeDatabase: release('database'),
  }
  return { open, actions }
}

function resourcesOpenAtExit(open: Set<string>, actions: DesktopShutdownActions): Promise<string[]> {
  const coordinator = new DesktopShutdownCoordinator(actions)
  return new Promise((exit) => {
    const quit = () => {
      let prevented = false
      coordinator.handleBeforeQuit({ preventDefault: () => { prevented = true } }, quit)
      if (!prevented) exit([...open])
    }
    quit()
    quit()
  })
}

describe('DesktopShutdownCoordinator', () => {
  it('lets the app exit only after every resource is released, also when the user quits twice', async () => {
    const { open, actions } = openAppResources()

    await expect(resourcesOpenAtExit(open, actions)).resolves.toEqual([])
  })

  it('still releases the other resources and exits when one cleanup fails', async () => {
    const { open, actions } = openAppResources()
    actions.destroyCodingAgents = () => { throw new Error('CLI cleanup failed') }

    await expect(resourcesOpenAtExit(open, actions)).resolves.toEqual(['coding agents'])
  })
})
