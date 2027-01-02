import { isRecord } from "../../shared/values";
import type { ToolResult } from "./types";

const MUSTACHE_PLACEHOLDER = /\{\{\s*(?!\.)[^}\n]{1,80}\}\}/g;
const ITOP_TEMPLATE_MACRO = /\$this->[A-Za-z_]\w*(?:->[A-Za-z_]\w*)*\$/g;
const BRACKETED_TOKEN = /\(([^()\n]{1,80})\)|\[([^\]\n]{1,80})\]|<([^<>\n]{1,80})>/g;
const WORD_SPLIT = /[\s_./&-]+/;
const XXX_MARKER = /^x{3,}$/;

const FILL_DIRECTIVE_VERBS = new Set([
  "insert", "enter", "fill", "replace", "specify",
  "isi", "masukkan", "sebutkan", "tuliskan", "tulis", "ganti",
]);
const SINGLE_WORD_SLOTS = new Set([
  "todo", "tbd", "tba", "placeholder",
  "nama", "name", "tanggal", "date", "waktu", "time", "jam",
  "layanan", "service", "perusahaan", "organisasi", "pelanggan", "customer",
  "estimasi", "eta", "solusi", "resolution", "penyebab", "tindakan",
]);
const TICKET_WORDS = new Set(["tiket", "ticket"]);
const TICKET_QUALIFIERS = new Set([
  "nomor", "no", "id", "ref", "referensi", "reference",
  "kode", "judul", "subjek", "subject", "status", "number", "title",
]);
const NAME_WORDS = new Set(["nama", "name"]);
const ENTITY_WORDS = new Set([
  "pelanggan", "customer", "client", "klien", "user", "pengguna", "pemohon",
  "caller", "requester", "requestor", "pic", "engineer", "teknisi",
  "agent", "agen", "petugas", "tim", "team", "perusahaan", "organisasi",
  "org", "company", "layanan", "service", "aplikasi", "app", "sistem",
  "system", "server", "host", "hostname", "perangkat", "device",
]);
const CONTACT_ATTRS = new Set(["nama", "name", "id", "email", "phone", "telepon", "kontak", "contact"]);
const YOUR_ATTRS = new Set(["name", "signature", "team", "company", "title", "role", "email", "phone"]);
const MULTI_WORD_SLOTS = new Set([
  "tanggal waktu", "date time", "hari tanggal", "root cause",
  "detail masalah", "deskripsi masalah", "issue detail", "issue details",
  "action taken", "hasil pengecekan", "nama lengkap", "full name",
]);

function isTwoWordSlot(first: string, second: string): boolean {
  if (TICKET_WORDS.has(first) && TICKET_QUALIFIERS.has(second)) return true;
  if (TICKET_QUALIFIERS.has(first) && TICKET_WORDS.has(second)) return true;
  if (NAME_WORDS.has(first) && ENTITY_WORDS.has(second)) return true;
  if (ENTITY_WORDS.has(first) && CONTACT_ATTRS.has(second)) return true;
  return first === "your" && YOUR_ATTRS.has(second);
}

function isBracketedPlaceholder(inner: string): boolean {
  const words = inner.trim().toLowerCase().split(WORD_SPLIT).filter(Boolean);
  const [first, second] = words;
  if (first === undefined) return false;
  if (words.length === 1) return SINGLE_WORD_SLOTS.has(first) || XXX_MARKER.test(first);
  if (FILL_DIRECTIVE_VERBS.has(first)) return true;
  if (second !== undefined && words.length === 2 && isTwoWordSlot(first, second)) return true;
  return MULTI_WORD_SLOTS.has(words.join(" "));
}

function addUnique(found: string[], seen: Set<string>, token: string): void {
  if (seen.has(token)) return;
  seen.add(token);
  found.push(token);
}

function findUnfilledPublicLogPlaceholders(text: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(MUSTACHE_PLACEHOLDER)) addUnique(found, seen, match[0]);
  for (const match of text.matchAll(ITOP_TEMPLATE_MACRO)) addUnique(found, seen, match[0]);
  for (const match of text.matchAll(BRACKETED_TOKEN)) {
    const inner = match[1] ?? match[2] ?? match[3] ?? "";
    if (isBracketedPlaceholder(inner)) addUnique(found, seen, match[0]);
  }
  return found;
}

function caselogMessageText(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (!isRecord(value)) return undefined;
  const item = value.add_item;
  if (isRecord(item) && typeof item.message === "string") return item.message;
  return undefined;
}

/**
 * Checks every customer-facing public log entry in an iTop write for unfilled template placeholders.
 * Refuses the proposal so broken canned replies are never queued for approval or sent to customers.
 */
export function refuseUnfilledPublicLogPlaceholders(
  fields: unknown,
  publicFieldNames: readonly string[],
): ToolResult | undefined {
  if (!isRecord(fields)) return undefined;
  const placeholders: string[] = [];
  const seen = new Set<string>();
  const affectedFields = new Set<string>();
  const publicSet = new Set(publicFieldNames.map((name) => name.toLowerCase()));
  for (const [key, value] of Object.entries(fields)) {
    if (!publicSet.has(key.toLowerCase())) continue;
    const text = caselogMessageText(value);
    if (text === undefined) continue;
    const hits = findUnfilledPublicLogPlaceholders(text);
    if (hits.length === 0) continue;
    affectedFields.add(key);
    for (const hit of hits) addUnique(placeholders, seen, hit);
  }
  if (placeholders.length === 0) return undefined;
  return {
    error: JSON.stringify({
      code: "UNFILLED_TEMPLATE_PLACEHOLDER",
      placeholders,
      fields: [...affectedFields],
      message: `The customer-visible public log still contains unfilled template placeholder(s): ${placeholders.join(", ")}. Replace them with the actual ticket reference and values from context, or ask the engineer for any missing value, before proposing a public_log update. No proposal was created.`,
    }),
  };
}
