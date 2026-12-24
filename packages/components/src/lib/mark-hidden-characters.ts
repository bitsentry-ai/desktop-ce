/** Whole emoji first, so that only the hidden characters outside them are captured. */
const EMOJI_OR_HIDDEN =
  /\p{Extended_Pictographic}\p{Emoji_Modifier}?[\uFE0E\uFE0F]?(?:\u200D(?=\p{Extended_Pictographic}))?|[\d#*]\uFE0F\u20E3|((?![\t\n\r])[\p{C}\p{Default_Ignorable_Code_Point}])/gu;

const mark = (text: string): string =>
  text.replace(EMOJI_OR_HIDDEN, (match, hidden?: string) => (hidden === undefined ? match : "\uFFFD"));

/**
 * A copy of a JSON value for an approver to read: each hidden or direction-changing character in its text and keys
 * shows as U+FFFD, so it cannot disguise what is sent. The invisible parts of an emoji stay. Keys that would
 * then read the same get one more U+FFFD each, so no field is lost.
 */
export function markHiddenCharacters<T>(value: T): T {
  if (value === undefined) return value;
  return JSON.parse(JSON.stringify(value), (_key, entry: unknown) => {
    if (typeof entry === "string") return mark(entry);
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return entry;
    const shown = new Map<string, unknown>();
    for (const [key, item] of Object.entries(entry)) {
      let name = mark(key);
      while (shown.has(name)) name += "\uFFFD";
      shown.set(name, item);
    }
    return Object.fromEntries(shown);
  }) as T;
}
