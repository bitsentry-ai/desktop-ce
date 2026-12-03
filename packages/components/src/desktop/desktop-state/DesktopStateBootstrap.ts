export { DesktopStateBootstrapView as DesktopStateBootstrap } from '../DesktopStateBootstrapView'
import { installDesktopState, type DesktopStateOptions } from '../installDesktopState'
import { ipcInvoke } from '../DesktopIpcRuntime'
import { subscribeToFullExecutions } from '../../services/subscribeToFullExecutions'
import { captureDesktopAnalyticsEvent } from '../DesktopPosthogRenderer'

type DesktopRunbookBridge = {
  runbooks: {
    onExecutionEvent: DesktopStateOptions['subscribeToRunbookExecutionEvents']
    onChanged?: DesktopStateOptions['subscribeToRunbookChangeEvents']
  }
}

type DesktopRunbookWindow = Window & {
  bitsentry?: DesktopRunbookBridge
}

const sharedIpcInvoke: DesktopStateOptions['ipcInvoke'] = (
  channel,
  ...args
) => ipcInvoke(channel as Parameters<typeof ipcInvoke>[0], ...args)

function subscribeToRunbookExecutionEvents(
  callback: Parameters<
    DesktopStateOptions['subscribeToRunbookExecutionEvents']
  >[0],
) {
  const desktopWindow: DesktopRunbookWindow = window
  if (desktopWindow.bitsentry === undefined) {
    throw new Error('Desktop runbook bridge is unavailable.')
  }

  const { runbooks } = desktopWindow.bitsentry
  return subscribeToFullExecutions(
    (onEvent) => runbooks.onExecutionEvent(onEvent),
    (executionId) => ipcInvoke<Parameters<typeof callback>[0]['execution'] | null>('runbooks:getExecution', { executionId }),
    callback,
  )
}

function subscribeToRunbookChangeEvents(
  callback: Parameters<
    DesktopStateOptions['subscribeToRunbookChangeEvents']
  >[0],
) {
  const desktopWindow: DesktopRunbookWindow = window
  const onChanged = desktopWindow.bitsentry?.runbooks?.onChanged
  if (typeof onChanged !== 'function') {
    console.warn(
      '[desktop-state] Runbook change bridge is unavailable; using non-destructive mirror sync only.',
    )
    return () => undefined
  }

  return onChanged(callback)
}

export function installDesktopWorkspace() {
  return installDesktopState({
    ipcInvoke: sharedIpcInvoke,
    captureDesktopAnalyticsEvent,
    subscribeToRunbookExecutionEvents,
    subscribeToRunbookChangeEvents,
  })
}
