import { hash, randomBytes, timingSafeEqual } from "node:crypto";

const KEY_START = "bsk_";
const VISIBLE_KEY_LENGTH = KEY_START.length + 6;

function hashMcpAccessKey(key: string): string {
  return hash("sha256", key, "hex");
}

/** A new key. Show `key` once and store only `hash` and `prefix`. */
export function createMcpAccessKey() {
  const key = `${KEY_START}${randomBytes(32).toString("base64url")}`;
  return { key, hash: hashMcpAccessKey(key), prefix: key.slice(0, VISIBLE_KEY_LENGTH) };
}

/** The stored key that `key` belongs to. Compares the hashes in constant time. */
export function findMcpAccessKey<T extends { hash: string }>(key: string, stored: readonly T[]): T | undefined {
  const received = Buffer.from(hashMcpAccessKey(key));
  return stored.find((candidate) => {
    const expected = Buffer.from(candidate.hash);
    return expected.length === received.length && timingSafeEqual(expected, received);
  });
}
