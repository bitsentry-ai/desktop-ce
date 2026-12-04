import log from 'electron-log'
import { runRunbooksCli } from './runRunbooksCli.js'
import {
  createLocalRunbookExecutionClient,
  getLocalRunbookHostErrorContext,
} from '../runtime/local-runbook-execution-host.js'

export async function runDesktopRunbooksEntry(
  run: typeof runRunbooksCli = runRunbooksCli,
): Promise<void> {
  log.transports.console.level = 'error'
  try {
    await run((options) => createLocalRunbookExecutionClient({
      userDataPath: options?.userDataPath,
      createHeadlessRuntime: async () => {
        const { DesktopRunbookRuntime } = await import('@bitsentry-desktop/runbook-runtime')
        return DesktopRunbookRuntime.create(options)
      },
    }))
  } catch (error: unknown) {
    let message = String(error)
    if (error instanceof Error) {
      message = error.message
    }
    process.stderr.write(`${message}\n`)
    const context = getLocalRunbookHostErrorContext(error)
    if (context !== undefined) {
      process.stderr.write(`[local-runbook-host] ${JSON.stringify(context)}\n`)
    }
    process.exitCode = 1
  }
}
