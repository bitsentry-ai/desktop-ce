import { mkdir, mkdtemp, rm, writeFile } from 'fs/promises'
import os from 'os'
import path from 'path'
import type { AccessLevel } from '../types.js'

export interface IsolatedAntigravityHome {
  /** Passed as `agy acp --gemini-dir`: where Antigravity keeps settings, hooks, connectors, MCP servers and conversations. */
  geminiDir: string
  dispose(): Promise<void>
}

/**
 * Gives one Antigravity run an empty config folder of its own. The user's sign-in is stored outside `~/.gemini`, so it
 * still applies, but their saved permission rules, hooks, connectors and MCP servers do not: the run reaches only the
 * tools BitSentry passes in, under BitSentry's permission policy, and its conversation never lands in the user's
 * own Antigravity history.
 *
 * Antigravity writes files in its working folder without asking, so below full access its own settings must deny that.
 */
export async function createIsolatedAntigravityHome(accessLevel: AccessLevel): Promise<IsolatedAntigravityHome> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'bitsentry-antigravity-'))
  const geminiDir = path.join(root, 'gemini')
  if (accessLevel !== 'full-access') {
    await mkdir(path.join(geminiDir, 'antigravity-cli'), { recursive: true })
    await writeFile(path.join(geminiDir, 'antigravity-cli', 'settings.json'), JSON.stringify({ permissions: { deny: ['write_file(*)', 'command(*)', 'unsandboxed(*)'] } }))
  }
  return {
    geminiDir,
    dispose: () => rm(root, { recursive: true, force: true }),
  }
}
