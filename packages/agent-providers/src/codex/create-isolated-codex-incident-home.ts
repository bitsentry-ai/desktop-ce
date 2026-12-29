import { access, lstat, mkdir, mkdtemp, rm, symlink } from 'fs/promises'
import os from 'os'
import path from 'path'

export interface IsolatedCodexIncidentHome {
  home: string
  dispose(): Promise<void>
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await access(filePath)
    return true
  } catch {
    return false
  }
}

/**
 * Codex resolves its global instructions relative to HOME. Isolated sessions
 * get an otherwise-empty temporary home, with authentication and session log
 * storage linked from the user's real home. The user's `config.toml` is omitted
 * intentionally so isolated sessions do not inherit global connectors or AGENTS.
 */
export async function createIsolatedCodexIncidentHome(
  userHome: string | undefined = process.env.HOME,
): Promise<IsolatedCodexIncidentHome> {
  const realHome = userHome?.trim() || os.homedir()
  const sourceCodexHome = process.env.CODEX_HOME?.trim() || path.join(realHome, '.codex')
  const authPath = path.join(sourceCodexHome, 'auth.json')

  const isolatedHome = await mkdtemp(path.join(os.tmpdir(), 'bitsentry-codex-home-'))
  try {
    const isolatedCodexHome = path.join(isolatedHome, '.codex')
    await mkdir(isolatedCodexHome)
    if (await exists(authPath)) {
      await symlink(authPath, path.join(isolatedCodexHome, 'auth.json'))
    }

    const sessionsPath = path.join(sourceCodexHome, 'sessions')
    if (await exists(sessionsPath)) {
      const metadata = await lstat(sessionsPath)
      if (metadata.isDirectory() || metadata.isSymbolicLink()) {
        await symlink(sessionsPath, path.join(isolatedCodexHome, 'sessions'))
      }
    }

    return {
      home: isolatedHome,
      dispose: () => rm(isolatedHome, { recursive: true, force: true }),
    }
  } catch (error) {
    await rm(isolatedHome, { recursive: true, force: true })
    const reason = error instanceof Error ? error.message : String(error)
    throw new Error(`Codex did not start: BitSentry could not link your Codex sign-in into a private folder for this incident chat (${reason}).`, { cause: error })
  }
}
