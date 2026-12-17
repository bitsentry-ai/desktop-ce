/** Whether every word typed in a list's search field appears in one of the row's texts, ignoring case. */
export function matchesSearch(
  query: string,
  texts: (string | null | undefined)[],
) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const haystack = texts
    .filter((text) => text !== null && text !== undefined)
    .join("\n")
    .toLowerCase();
  return words.every((word) => haystack.includes(word));
}
