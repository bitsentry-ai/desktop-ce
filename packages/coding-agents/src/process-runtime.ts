import { execFile, spawn, spawnSync } from 'child_process'
import { access, readdir } from 'fs/promises'

export type CodingAgentsExecFile = (
  command: string,
  args: string[],
  options: { timeout: number; env: NodeJS.ProcessEnv },
  callback: (error: Error | null, stdout: string, stderr: string) => void,
) => ReturnType<typeof execFile>

export interface CodingAgentsProcessRuntime {
  execFile: CodingAgentsExecFile
  spawn: typeof spawn
  spawnSync: typeof spawnSync
  access: typeof access
  readdir: typeof readdir
}

const defaultRuntime: CodingAgentsProcessRuntime = {
  execFile,
  spawn,
  spawnSync,
  access,
  readdir,
}

type CodingAgentsProcessRuntimeGlobal = typeof globalThis & {
  __BITSENTRY_CODING_AGENTS_PROCESS_RUNTIME__?: CodingAgentsProcessRuntime
}

export function getCodingAgentsProcessRuntime(): CodingAgentsProcessRuntime {
  return (globalThis as CodingAgentsProcessRuntimeGlobal).__BITSENTRY_CODING_AGENTS_PROCESS_RUNTIME__ ?? defaultRuntime
}

export function setCodingAgentsProcessRuntimeForTesting(
  overrides: Partial<CodingAgentsProcessRuntime>,
): void {
  ;(globalThis as CodingAgentsProcessRuntimeGlobal).__BITSENTRY_CODING_AGENTS_PROCESS_RUNTIME__ = {
    ...defaultRuntime,
    ...overrides,
  }
}
