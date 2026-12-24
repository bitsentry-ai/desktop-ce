const HIDDEN_CHARACTERS = /(?![\uFE0F\u200C\u200D])\p{Default_Ignorable_Code_Point}/gu;

/** Drops invisible and text-reordering characters from every string in a JSON value, so a reviewer sees all of it. */
export function withoutHiddenCharacters<T>(value: T): T {
  return JSON.parse(JSON.stringify(value).replace(HIDDEN_CHARACTERS, "")) as T;
}
