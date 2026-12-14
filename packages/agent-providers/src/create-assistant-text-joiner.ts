/**
 * Joins an agent's separate text blocks into one reply with a blank line
 * between them, so text written before a tool call does not run into the text
 * after it. Codex applies the same rule to its agent message items.
 */
export interface AssistantTextJoiner {
  /** Marks that the next text starts a new block, for example after a tool call. */
  startBlock: () => void
  /**
   * Returns `text` as it should be appended and streamed, with a blank line in
   * front when it opens a new block. `blockKey` is the agent's own id for the
   * text block, when it has one; a change of key starts a new block.
   */
  join: (text: string, blockKey?: string) => string
}

export function createAssistantTextJoiner(): AssistantTextJoiner {
  let lastCharacter = ''
  let lastBlockKey: string | undefined
  let breakPending = false
  return {
    startBlock: () => {
      breakPending = true
    },
    join: (text, blockKey) => {
      if (text.length === 0) return ''
      if (blockKey !== undefined) {
        if (lastBlockKey !== undefined && blockKey !== lastBlockKey) breakPending = true
        lastBlockKey = blockKey
      }
      const needsBreak = breakPending && lastCharacter !== '' && !/\s/.test(lastCharacter)
      breakPending = false
      const joined = needsBreak ? `\n\n${text}` : text
      lastCharacter = joined.slice(-1)
      return joined
    },
  }
}
