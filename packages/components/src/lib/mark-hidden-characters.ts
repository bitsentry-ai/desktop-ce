import { createContext } from "react";

/** Whole emoji first, so that only the hidden characters outside them are captured. */
const EMOJI_OR_HIDDEN =
  /(?!\p{C})\p{Extended_Pictographic}[\uFE0E\uFE0F\p{Emoji_Modifier}]?(?:\u200D(?=(?!\p{C})\p{Extended_Pictographic}))?|[\d#*]\uFE0F\u20E3|([^\P{C}\t\n\r]|\p{Default_Ignorable_Code_Point})/gu;

const mark = (text: string, replacement = "\uFFFD"): string =>
  text.replace(EMOJI_OR_HIDDEN, (match, hidden?: string) => (hidden === undefined ? match : replacement));

/** Whether the text names this title. Nobody can type a hidden character, so the title also counts as shown or without them. */
export function confirmsTitle(typed: string, title: string): boolean {
  return typed === title || (typed !== "" && [mark(title), mark(title, "")].includes(typed));
}

/** Marks the names in one list. Different names that would then read the same get one more U+FFFD each. */
export function createNameMarker(): (name: string) => string {
  const stored = new Map<string, string>();
  return (name) => {
    let shown = mark(name);
    while ((stored.get(shown) ?? name) !== name) shown += "\uFFFD";
    stored.set(shown, name);
    return shown;
  };
}

/** The marker that all parts of one shown value use, so that a name reads the same in each of them. */
export const NameMarkerContext = createContext<ReturnType<typeof createNameMarker> | null>(null);

/**
 * A copy of a JSON value for an approver to read: each hidden or direction-changing character in its text and keys
 * shows as U+FFFD, so it cannot disguise what is sent. The invisible parts of an emoji stay, and no field is lost.
 */
export function markHiddenCharacters<T>(value: T): T {
  if (value === undefined) return value;
  const markName = createNameMarker();
  return JSON.parse(JSON.stringify(value), (_key, entry: unknown) => {
    if (typeof entry === "string") return mark(entry);
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return entry;
    return Object.fromEntries(Object.entries(entry).map(([key, item]) => [markName(key), item]));
  }) as T;
}
