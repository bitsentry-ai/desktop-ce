import { createCommandInvocation } from '@bitsentry-ce/agent-providers/probe'
import { getAgentProcessRuntime } from '@bitsentry-ce/agent-providers/process'
import { agentCliEnv } from './agent-cli-env.js'

export interface AgentCliCommandResult {
  stdout: string
  stderr: string
  exitCode: number | null
  timedOut: boolean
}

/**
 * Runs a short CLI command and resolves with its output whatever the exit
 * code, because status commands exit non-zero when signed out. Rejects only
 * when the command could not start.
 */
export function runAgentCliCommand(
  binaryPath: string,
  args: string[],
  options: { timeoutMs: number; env?: NodeJS.ProcessEnv },
): Promise<AgentCliCommandResult> {
  const invocation = createCommandInvocation(binaryPath, args)
  const env = options.env ?? agentCliEnv()
  return new Promise((resolve, reject) => {
    const child = getAgentProcessRuntime().execFile(
      invocation.command,
      invocation.args,
      { timeout: options.timeoutMs, env },
      (error, stdout, stderr) => {
        if (error !== null && 'code' in error && typeof error.code === 'string') {
          reject(new Error(`Could not start ${binaryPath} (${error.code}).`))
          return
        }
        const timedOut = error !== null && 'killed' in error && error.killed === true
        resolve({ stdout, stderr, exitCode: child.exitCode, timedOut })
      },
    )
  })
}
