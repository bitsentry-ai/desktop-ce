import { createCodingAgentsProcessEnv } from '../process/process-env.js'
import { createProcessPool } from '../process/process-pool.js'
import { CodexAppServerClient, type CodexClientInfo } from './client.js'
import {
  createIsolatedCodexIncidentHome,
  type IsolatedCodexIncidentHome,
} from './create-isolated-codex-incident-home.js'

export interface CodexAppServerSpec {
  binaryPath: string
  cwd: string
  args: string[] | undefined
  /**
   * When set (or `isolatedHome: true`), runs the app-server with an isolated HOME
   * that omits user `config.toml`. Concurrent isolated sessions share ONE pooled
   * app-server process (keyed on boolean isolation, NOT session ID) so symlinked
   * `auth.json` token refreshes cannot race across processes (T3 Code C3).
   */
  isolatedSessionId?: string
  isolatedHome?: boolean
  clientInfo?: CodexClientInfo
}

export interface PooledCodexAppServer {
  client: CodexAppServerClient
  home: IsolatedCodexIncidentHome | undefined
}

function shouldIsolateHome(spec: CodexAppServerSpec): boolean {
  return spec.isolatedHome === true || spec.isolatedSessionId !== undefined
}

/** Lends a running `codex app-server` per turn; concurrent turns share it. */
export const borrowCodexAppServer = createProcessPool<CodexAppServerSpec, PooledCodexAppServer>({
  keyFor: (spec) =>
    JSON.stringify([
      spec.binaryPath,
      spec.args ?? [],
      spec.cwd,
      shouldIsolateHome(spec),
      createCodingAgentsProcessEnv(process.env),
    ]),
  create: async (spec) => {
    const home = shouldIsolateHome(spec) ? await createIsolatedCodexIncidentHome() : undefined
    return {
      client: new CodexAppServerClient(spec.binaryPath, spec.cwd, spec.args, {
        home: home?.home,
        clientInfo: spec.clientInfo,
      }),
      home,
    }
  },
  start: async ({ client }, onExit) => {
    client.once('closed', onExit)
    await client.start()
  },
  close: async ({ client, home }) => {
    await client.kill()
    await home?.dispose()
  },
})
