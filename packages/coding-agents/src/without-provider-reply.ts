import { ProviderReplyError } from '@bitsentry-ce/agent-providers/process'
import { AI_PROVIDER_FAILED } from '@bitsentry-ce/core/features/agent-runtime/types'
import { codingAgentsLogger as log } from './logger.js'

/** The same error, or a plain one without a cause when the AI provider wrote it. The log keeps the reply. */
export function withoutProviderReply<T>(error: T, provider: string): T | Error {
  let source: unknown = error
  while (source instanceof Error && !(source instanceof ProviderReplyError)) source = source.cause
  if (!(source instanceof ProviderReplyError)) return error
  log.warn(`[llm-provider] ${provider} failed:`, error)
  return new Error(AI_PROVIDER_FAILED)
}
