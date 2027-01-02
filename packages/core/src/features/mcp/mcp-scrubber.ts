import { isJsonObject, type JsonObject, type JsonValue } from "../../shared/json";
import { isSecretUrlEntry, looksLikeMcpSecret } from "./mcp-policy";
import { truncateUtf8Bytes, utf8ByteLength } from "./utf8-byte-length";

const REDACTED = "[REDACTED]";
const AUTH_SCHEMES = new Set(["bearer", "basic", "token", "apikey", "digest"]);
const DIGEST_PARAMS = /\b(?:response|nonce|cnonce|opaque)\s*=\s*(?:"([^"]+)"|([^,\s]+))/gi;
const MCP_WITHHELD_OUTPUT_TEXT = "[Output redacted: secret filter capacity exceeded]";

/** Extracts credential tokens carried inside an HTTP Authorization header value. */
export function extractAuthHeaderSecrets(raw: string): string[] {
  const header = raw.trim();
  const space = header.search(/\s/);
  if (space === -1) return [];
  const scheme = header.slice(0, space).toLowerCase();
  if (!AUTH_SCHEMES.has(scheme)) return [];
  const rest = header.slice(space).trim();
  if (scheme === "digest") return [rest, ...[...rest.matchAll(DIGEST_PARAMS)].map((m) => m[1] ?? m[2]).filter(Boolean)];
  if (/\s/.test(rest)) return [];
  if (scheme !== "basic") return [rest];
  try {
    const login = new TextDecoder().decode(Uint8Array.from(atob(rest), (ch) => ch.charCodeAt(0)));
    const colon = login.indexOf(":");
    return colon === -1 ? [rest] : [rest, login.slice(colon + 1)];
  } catch {
    return [rest];
  }
}

/** Extracts credential values embedded in a URL's userinfo, query parameters, or fragment. */
export function extractUrlSecrets(rawUrl: string): string[] {
  if (!URL.canParse(rawUrl)) return [];
  const url = new URL(rawUrl);
  const found: string[] = url.password ? [url.password] : [];
  const frag = url.hash.slice(1);
  for (const params of [url.searchParams, new URLSearchParams(frag)]) {
    for (const entry of params) if (isSecretUrlEntry(entry)) found.push(entry[1]);
  }
  if (frag && looksLikeMcpSecret(frag)) found.push(frag);
  return found;
}

function variantsOf(raw: string): string[] {
  const s = raw.trim();
  if (s.length === 0) return [];
  const out = new Set<string>([s]);
  const esc = JSON.stringify(s).slice(1, -1);
  if (esc.length > 0) {
    out.add(esc);
    const esc2 = JSON.stringify(esc).slice(1, -1);
    if (esc2 !== esc) out.add(esc2);
  }
  if (s.length < 6) return [...out];
  try {
    const enc = encodeURIComponent(s);
    out.add(enc);
    out.add(enc.replaceAll("%20", "+"));
  } catch {
    return [...out];
  }
  const b64 = btoa(Array.from(new TextEncoder().encode(s), (b) => String.fromCharCode(b)).join(""));
  out.add(b64);
  out.add(b64.replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", ""));
  return [...out];
}

function addVariants(set: Set<string>, raw: string, budget: { bytes: number }): boolean {
  for (const v of variantsOf(raw)) {
    if (set.has(v)) continue;
    budget.bytes += utf8ByteLength(v);
    if (set.size >= 512 || budget.bytes > 1024 * 1024) return false;
    set.add(v);
  }
  return true;
}

function compileRegex(secrets: Iterable<string>): RegExp | null | "withhold" {
  const set = new Set<string>();
  const budget = { bytes: 0 };
  for (const raw of secrets) if (!addVariants(set, raw, budget)) return "withhold";
  if (set.size === 0) return null;
  try {
    const src = [...set].sort((a, b) => b.length - a.length).map((v) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
    return new RegExp(src, "g");
  } catch {
    return "withhold";
  }
}

/** Scrubs known server credentials (raw, JSON-escaped, URL-encoded, base64, Basic/Digest) from MCP outputs. */
export class McpSecretScrubber {
  private readonly regex: RegExp | null | "withhold";

  constructor(secrets: Iterable<string>) {
    this.regex = compileRegex(secrets);
  }

  hasSecret(text: string): boolean {
    if (this.regex === "withhold") return true;
    if (this.regex === null) return false;
    this.regex.lastIndex = 0;
    return this.regex.test(text);
  }

  text(raw: string, maxBytes: number): { text: string; byteLength: number; truncated: boolean } {
    if (this.regex === "withhold") return truncateUtf8Bytes(MCP_WITHHELD_OUTPUT_TEXT, maxBytes);
    return truncateUtf8Bytes(this.regex ? raw.replace(this.regex, REDACTED) : raw, maxBytes);
  }

  json(value: JsonObject, maxBytes: number): JsonObject | undefined {
    if (this.regex === "withhold") return undefined;
    try {
      const scrubbed = this.scrub(value, maxBytes, 0);
      return isJsonObject(scrubbed) && utf8ByteLength(JSON.stringify(scrubbed)) <= maxBytes ? scrubbed : undefined;
    } catch {
      return undefined;
    }
  }

  message(raw: string): string {
    const { text } = this.text(raw, 8_192);
    return text.length <= 2_048 ? text : `${text.slice(0, 2_045)}...`;
  }

  private scrub(value: JsonValue, maxBytes: number, depth: number): JsonValue {
    if (depth > 32 || this.regex === "withhold") throw new Error("OUTPUT_REJECTED");
    if (typeof value === "string") {
      const res = this.text(value, maxBytes);
      if (res.truncated) throw new Error("OUTPUT_REJECTED");
      return res.text;
    }
    if (Array.isArray(value)) return value.map((item) => this.scrub(item, maxBytes, depth + 1));
    if (!isJsonObject(value)) return value;
    const out: JsonObject = {};
    for (const [k, child] of Object.entries(value)) {
      const key = this.text(k, 1_024);
      if (key.truncated) throw new Error("OUTPUT_REJECTED");
      Object.defineProperty(out, key.text, { value: this.scrub(child, maxBytes, depth + 1), enumerable: true, configurable: true, writable: true });
    }
    return out;
  }
}
