/** A failure in the AI provider's own words. They can repeat a key, an account name or a link, so do not show them. */
export class ProviderReplyError extends Error {
  override name = 'ProviderReplyError'
}
