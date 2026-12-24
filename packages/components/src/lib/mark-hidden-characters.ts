const HIDDEN_CHARACTERS =
  /(?![\t\n\r]|(?<=[\p{Extended_Pictographic}\p{Emoji_Modifier}\uFE0F])[\uFE0F\u200D])[\p{C}\p{Default_Ignorable_Code_Point}]/gu;

const mark = (text: string): string => text.replace(HIDDEN_CHARACTERS, "\uFFFD");

/**
 * A copy of a JSON value for an approver to read: each hidden or direction-changing character in its text and keys
 * shows as U+FFFD, so it cannot disguise what is sent. The joiners inside an emoji stay.
 */
export function markHiddenCharacters<T>(value: T): T {
  return JSON.parse(JSON.stringify(value), (_key, entry: unknown) => {
    if (typeof entry === "string") return mark(entry);
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return entry;
    return Object.fromEntries(Object.entries(entry).map(([key, item]) => [mark(key), item]));
  }) as T;
}
