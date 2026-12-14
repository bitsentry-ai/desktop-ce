import { createClaudeCodeSubscriptionEnv as createAgentClaudeCodeSubscriptionEnv } from '@bitsentry-ce/agent-providers/process'

const BITSENTRY_DESKTOP_CLAUDE_CLIENT_APP = 'bitsentry-desktop/0.1.0'

/** Builds the env for a Claude Code run: subscription auth only, identified as BitSentry Desktop. */
export function createClaudeCodeSubscriptionEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return createAgentClaudeCodeSubscriptionEnv(baseEnv, { clientApp: BITSENTRY_DESKTOP_CLAUDE_CLIENT_APP })
}
