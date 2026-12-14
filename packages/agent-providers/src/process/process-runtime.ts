import { execFile, spawn, spawnSync } from 'child_process'
import { access, readdir } from 'fs/promises'

type AgentProcessExecFile = (
  command: string,
  args: string[],
  options: { timeout: number; env: NodeJS.ProcessEnv; maxBuffer?: number },
  callback: (error: Error | null, stdout: string, stderr: string) => void,
) => ReturnType<typeof execFile>

/** The process and file-system calls agent providers make, replaceable in tests. */
export interface AgentProcessRuntime {
  execFile: AgentProcessExecFile
  spawn: typeof spawn
  spawnSync: typeof spawnSync
  access: typeof access
  readdir: typeof readdir
}

const defaultRuntime: AgentProcessRuntime = {
  execFile,
  spawn,
  spawnSync,
  access,
  readdir,
}

type AgentProcessRuntimeGlobal = typeof globalThis & {
  __BITSENTRY_CODING_AGENTS_PROCESS_RUNTIME__?: AgentProcessRuntime
}

/** Returns the process runtime: the Node defaults unless a test replaced them. */
export function getAgentProcessRuntime(): AgentProcessRuntime {
  return (globalThis as AgentProcessRuntimeGlobal).__BITSENTRY_CODING_AGENTS_PROCESS_RUNTIME__ ?? defaultRuntime
}

/** Replaces some process calls for every provider in this process. For tests only. */
export function setAgentProcessRuntimeForTesting(
  overrides: Partial<AgentProcessRuntime>,
): void {
  ;(globalThis as AgentProcessRuntimeGlobal).__BITSENTRY_CODING_AGENTS_PROCESS_RUNTIME__ = {
    ...defaultRuntime,
    ...overrides,
  }
}
