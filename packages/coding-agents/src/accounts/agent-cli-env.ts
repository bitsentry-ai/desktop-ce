import { createCodingAgentsProcessEnv, withAgentHomeEnv } from '@bitsentry-ce/agent-providers/process'
import { createClaudeCodeSubscriptionEnv } from '../createClaudeCodeSubscriptionEnv.js'

/**
 * Environment for an account, limits or sign-in call to a coding agent CLI.
 * Keeps `CLAUDE_CONFIG_DIR` and `CODEX_HOME`, so the call reads the same
 * account and history as the user's terminal. On Windows their names match
 * in any case, as Windows treats environment names.
 */
export function agentCliEnv(baseEnv: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  return withAgentHomeEnv(createCodingAgentsProcessEnv(baseEnv), baseEnv, platform)
}

/** Like `agentCliEnv`, without the API key settings, so Claude Code uses its claude.ai sign-in. */
export function claudeCliEnv(baseEnv: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  return withAgentHomeEnv(createClaudeCodeSubscriptionEnv(baseEnv), baseEnv, platform)
}
