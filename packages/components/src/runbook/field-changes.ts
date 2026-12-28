import { isJsonInputObject, type JsonInputObject } from "@bitsentry-ce/core/shared/json";

import { pairLine } from "./recordTable";
import { parseJsonContainer } from "./runOutputFormat";

export interface FieldChange {
  /** The stored field, then the keys and list positions (from 1) inside it. */
  path: string[];
  before: unknown;
  after: unknown;
}

export function omitFields(value: JsonInputObject, omitted: ReadonlySet<string>): JsonInputObject {
  return Object.fromEntries(Object.entries(value).filter(([key]) => !omitted.has(key)));
}

/** A list of `{ key, value }` pairs as one line for each pair; null for anything else. */
export function pairLines(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const lines = value.map(pairLine).filter((line) => line !== null);
  return lines.length === value.length ? lines : null;
}

function changesByKey(before: Iterable<[string, unknown]>, after: Iterable<[string, unknown]>, path: string[]): FieldChange[] {
  const old = new Map(before);
  const current = new Map(after);
  return [...new Set([...old.keys(), ...current.keys()])].flatMap((key) => findChanges(old.get(key), current.get(key), [...path, key]));
}

const numberedEntries = (items: unknown[]) => items.map((item, index): [string, unknown] => [String(index + 1), item]);

const isPair = (item: unknown) => isJsonInputObject(item) && typeof item.key === "string" && "value" in item && Object.keys(item).length === 2;

/** A list of `{ key, value }` pairs changes as a whole, so that each pair keeps its key; other lists of records change entry by entry. */
function findListChanges(before: unknown[], after: unknown[], path: string[]): FieldChange[] {
  const items = [...before, ...after];
  if (!items.every(isPair) && items.every(isJsonInputObject)) return changesByKey(numberedEntries(before), numberedEntries(after), path);
  return JSON.stringify(before) === JSON.stringify(after) ? [] : [{ path, before, after }];
}

/** The data in a JSON text, or null when the text holds something that the data loses, such as a repeated key or a long number. */
function parseLossless(text: unknown) {
  if (typeof text !== "string") return null;
  const data = parseJsonContainer(text);
  return [JSON.stringify(data), JSON.stringify(data, null, 2)].includes(text) ? data : null;
}

/** Every value that differs, at the deepest field that holds it. Compares stored text, before hidden characters are marked. */
export function findChanges(before: unknown, after: unknown, path: string[] = []): FieldChange[] {
  if (before === after) return [];
  if (isJsonInputObject(before) && isJsonInputObject(after)) return changesByKey(Object.entries(before), Object.entries(after), path);
  if (Array.isArray(before) && Array.isArray(after)) return findListChanges(before, after, path);
  const oldData = parseLossless(before);
  const newData = parseLossless(after);
  const dataChanges = oldData === null || newData === null ? [] : findChanges(oldData, newData, path);
  return dataChanges.length > 0 ? dataChanges : [{ path, before, after }];
}
