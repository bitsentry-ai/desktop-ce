import { mkdtemp, rm } from 'fs/promises'
import os from 'os'
import path from 'path'

export interface IsolatedAntigravityHome {
  /** Passed as `agy acp --gemini-dir`: where Antigravity keeps settings, hooks, plugins, MCP servers and conversations. */
  geminiDir: string
  dispose(): Promise<void>
}

/**
 * Gives one Antigravity run an empty config folder of its own. The user's sign-in is stored outside `~/.gemini`, so it
 * still applies, but their saved permission rules, hooks, plugins and MCP servers do not: the run reaches only the
 * tools BitSentry passes in, under BitSentry's permission policy, and its conversation never lands in the user's
 * own Antigravity history.
 */
export async function createIsolatedAntigravityHome(): Promise<IsolatedAntigravityHome> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'bitsentry-antigravity-'))
  return {
    geminiDir: path.join(root, 'gemini'),
    dispose: () => rm(root, { recursive: true, force: true }),
  }
}
