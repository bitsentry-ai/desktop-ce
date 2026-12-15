import { homedir } from 'os'
import { z } from 'zod'
import { CodexAppServerClient } from '@bitsentry-ce/agent-providers/codex'
import type { JsonObject } from '../json.types.js'
import { agentCliEnv } from './agent-cli-env.js'

/** A short-lived `codex app-server` used only for account and limit calls. */
export interface CodexAccountSession {
  request<T>(method: string, params: JsonObject, schema: z.ZodType<T>): Promise<T>
  onNotification(listener: (method: string, params: unknown) => void): void
  /** Called once when the app-server stops, whether it was closed or it crashed. */
  onClosed(listener: () => void): void
  close(): Promise<void>
}

export type OpenCodexAccountSession = (binaryPath: string) => Promise<CodexAccountSession>

const CODEX_ACCOUNT_TIMEOUT_MS = 15_000

const notificationSchema = z.object({ method: z.string(), params: z.unknown() })

export const codexAccountReadSchema = z.object({
  account: z
    .object({
      type: z.string(),
      email: z.string().nullish(),
      planType: z.string().nullish(),
    })
    .nullish(),
  requiresOpenaiAuth: z.boolean().nullish(),
})

const CODEX_PLAN_LABELS = new Map<string, string>([
  ['free', 'ChatGPT Free'],
  ['go', 'ChatGPT Go'],
  ['plus', 'ChatGPT Plus'],
  ['pro', 'ChatGPT Pro'],
  ['prolite', 'ChatGPT Pro 100'],
  ['promax', 'ChatGPT Pro 500'],
  ['team', 'ChatGPT Team'],
  ['business', 'ChatGPT Business'],
  ['enterprise', 'ChatGPT Enterprise'],
  ['edu', 'ChatGPT Edu'],
])

/** The product name of a ChatGPT plan, or undefined for a plan this app does not know. */
export function codexPlanLabel(planType: string | null | undefined): string | undefined {
  if (planType === null || planType === undefined) return undefined
  return CODEX_PLAN_LABELS.get(planType.toLowerCase())
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, onTimeout: () => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      onTimeout()
      reject(new Error('The Codex app-server did not answer in time.'))
    }, timeoutMs)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error: unknown) => {
        clearTimeout(timer)
        reject(error instanceof Error ? error : new Error(String(error)))
      },
    )
  })
}

/** Starts `codex app-server` in the home folder, with a timeout on start and on every request. */
export const openCodexAccountSession: OpenCodexAccountSession = async (binaryPath) => {
  const client = new CodexAppServerClient(binaryPath, homedir(), [], { requestTimeoutMs: CODEX_ACCOUNT_TIMEOUT_MS, env: agentCliEnv() })
  try {
    await withTimeout(client.start(), CODEX_ACCOUNT_TIMEOUT_MS, () => {
      void client.kill()
    })
  } catch (error) {
    await client.kill()
    throw error
  }
  return {
    async request(method, params, schema) {
      const result = await client.sendRequest(method, params)
      return schema.parse(result)
    },
    onNotification(listener) {
      client.on('notification', (payload: unknown) => {
        const parsed = notificationSchema.safeParse(payload)
        if (parsed.success) listener(parsed.data.method, parsed.data.params)
      })
    },
    onClosed(listener) {
      if (!client.isRunning) {
        listener()
        return
      }
      client.once('closed', () => listener())
    },
    close: () => client.kill(),
  }
}
