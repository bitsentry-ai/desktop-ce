import { spawn } from 'node:child_process'
import { setAgentProcessRuntimeForTesting } from '@bitsentry-ce/agent-providers/process'

/** Runs `script` in Node instead of the agent CLI, and records how each process was started. */
export function fakeAgentCli(script: string) {
  const pids: number[] = []
  const calls: { args: readonly string[]; env: NodeJS.ProcessEnv; cwd: string | URL | undefined }[] = []
  setAgentProcessRuntimeForTesting({
    spawn: ((_command: string, args: readonly string[], options: Parameters<typeof spawn>[2]) => {
      calls.push({ args, env: { ...options.env }, cwd: options.cwd })
      const child = spawn(process.execPath, ['-e', script], options)
      if (child.pid !== undefined) pids.push(child.pid)
      return child
    }) as typeof spawn,
  })
  return { pids, calls }
}
