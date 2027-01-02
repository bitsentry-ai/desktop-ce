import type { JsonObject } from "../../shared/json";
import { isRecord } from "../../shared/values";
import type { McpToolDescriptor, McpToolRiskLevel } from "./mcp.schemas";
import { truncateUtf8Bytes, utf8ByteLength } from "./utf8-byte-length";

const K1 = 1.2;
const B = 0.75;
const EXACT_NAME_BONUS = 10;
const PREFIX_WEIGHT = 0.5;
const TYPO_WEIGHT = 0.45;
const MIN_TRIGRAM_OVERLAP = 0.25;
const MAX_PROPERTY_DEPTH = 4;
const DEFAULT_LIMIT = 10;
const DEFAULT_SCHEMA_BUDGET_BYTES = 8_000;
const INPUT_SCHEMA_KEY_BYTES = ',"inputSchema":'.length;
const SCHEMA_OMITTED_BYTES = ',"schemaOmitted":true'.length;
const ELLIPSIS = "...";
const WORD = /[A-Z]+(?![a-z])[a-z0-9]*|[A-Z]?[a-z0-9]+/g;
const nameCollator = new Intl.Collator();

interface McpSearchableTool {
  serverId: string;
  serverName: string;
  toolName: string;
  canonicalName: string;
  title?: string;
  description: string;
  inputSchema: JsonObject;
  riskLevel: McpToolRiskLevel;
  utf8SchemaBytes: number;
}

interface McpRankRequest {
  query: string;
  serverName?: string;
  readOnlyOnly?: boolean;
  limit?: number;
}

type SearchHit = Omit<McpToolDescriptor, "inputSchema" | "annotations"> & {
  score: number;
  inputSchema?: JsonObject;
  schemaOmitted?: boolean;
  descriptionTruncated?: boolean;
};

/** Byte-budgeted answer of {@link searchMcpTools}. */
export interface McpSearchResult {
  items: SearchHit[];
  totalMatches: number;
  usedBytes: number;
  maxBytes: number;
  truncated: boolean;
}

interface RankedTool<T> {
  tool: T;
  score: number;
}

interface RankResult<T> {
  matches: Array<RankedTool<T>>;
  totalMatches: number;
}

interface IndexedDoc {
  weights: Map<string, number>;
  length: number;
}

/** Splits text into lowercase ASCII words, also at camelCase borders. */
export function tokenizeMcpSearchText(text: string): string[] {
  return text.match(WORD)?.map((word) => word.toLowerCase()) ?? [];
}

function propertyNames(schema: JsonObject, found: string[] = [], depth = 0): string[] {
  const { properties } = schema;
  if (depth > MAX_PROPERTY_DEPTH || !isRecord(properties)) return found;
  for (const name of Object.keys(properties)) {
    found.push(name);
    const child = properties[name];
    if (isRecord(child)) propertyNames(child, found, depth + 1);
  }
  return found;
}

function boundedDistance(a: string, b: string, limit: number): number {
  let prev = Array.from({ length: b.length + 1 }, (_v, j) => j);
  let curr = new Array<number>(b.length + 1);
  for (let i = 1; i <= a.length; i += 1) {
    const code = a.charCodeAt(i - 1);
    let best = i;
    curr[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const dist = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + (code === b.charCodeAt(j - 1) ? 0 : 1));
      curr[j] = dist;
      if (dist < best) best = dist;
    }
    if (best > limit) return limit + 1;
    [prev, curr] = [curr, prev];
  }
  return prev[b.length];
}

function trigrams(terms: Iterable<string>): Set<string> {
  const found = new Set<string>();
  for (const term of terms) {
    const padded = `  ${term} `;
    for (let i = 0; i + 3 <= padded.length; i += 1) found.add(padded.slice(i, i + 3));
  }
  return found;
}

function roundScore(score: number): number {
  return Math.round(score * 1_000) / 1_000;
}

/** Ranks MCP tools by exact name, BM25 relevance, prefix, typo distance and shared trigrams. */
export class McpSearchIndex<T extends McpSearchableTool = McpToolDescriptor> {
  private readonly postings = new Map<string, Array<[number, number]>>();
  private readonly exactNames = new Map<string, number[]>();
  private readonly servers: string[] = [];
  private readonly termsByLength = new Map<number, string[]>();

  constructor(private readonly tools: readonly T[]) {
    const docFreq = new Map<string, number>();
    const docs = tools.map((tool, pos) => this.extractDoc(tool, pos, docFreq));
    const totalLength = docs.reduce((sum, d) => sum + d.length, 0);
    this.buildPostings(docs, docFreq, Math.max(1, totalLength / Math.max(1, tools.length)));
    for (const term of this.postings.keys()) {
      const bucket = this.termsByLength.get(term.length);
      if (bucket) bucket.push(term);
      else this.termsByLength.set(term.length, [term]);
    }
  }

  /** The best tools, at most `limit` when it is set, and how many matched in total. */
  rank(request: McpRankRequest): RankResult<T> {
    const query = request.query.trim();
    const terms = [...new Set(tokenizeMcpSearchText(query))];
    const server = request.serverName?.trim().toLowerCase();
    const isAllowed = (pos: number) =>
      (!server || this.servers[pos] === server) &&
      (request.readOnlyOnly !== true || this.tools[pos].riskLevel === "read");
    if (terms.length === 0) {
      const all = this.tools
        .map((tool, pos) => ({ tool, pos }))
        .filter(({ pos }) => isAllowed(pos))
        .sort((a, b) => nameCollator.compare(a.tool.canonicalName, b.tool.canonicalName));
      return { matches: all.slice(0, request.limit).map(({ tool }) => ({ tool, score: 0 })), totalMatches: all.length };
    }
    const scores = new Map<number, number>();
    const add = (pos: number, delta: number) => {
      if (isAllowed(pos)) scores.set(pos, (scores.get(pos) ?? 0) + delta);
    };
    for (const term of terms) this.scoreTerm(term, 1, add);
    for (const pos of this.exactNames.get(query.toLowerCase()) ?? []) add(pos, EXACT_NAME_BONUS);
    if (scores.size < (request.limit ?? DEFAULT_LIMIT)) {
      for (const term of terms) this.scoreSimilar(term, add);
    }
    if (scores.size === 0) this.scoreTrigrams(terms, add);
    const ranked = [...scores.entries()]
      .map(([pos, raw]) => ({ tool: this.tools[pos], score: roundScore(raw) }))
      .filter(({ score }) => score > 0)
      .sort((a, b) => b.score - a.score || nameCollator.compare(a.tool.canonicalName, b.tool.canonicalName));
    return { matches: ranked.slice(0, request.limit), totalMatches: ranked.length };
  }

  private extractDoc(tool: T, pos: number, docFreq: Map<string, number>): IndexedDoc {
    const weights = new Map<string, number>();
    let length = 0;
    const add = (text: string, w: number) => {
      for (const term of tokenizeMcpSearchText(text)) {
        weights.set(term, (weights.get(term) ?? 0) + w);
        length += w;
      }
    };
    add(tool.toolName, 4);
    add(tool.serverName, 3);
    add(tool.title ?? "", 2);
    add(tool.description, 1);
    for (const name of propertyNames(tool.inputSchema)) add(name, 1.5);
    for (const term of weights.keys()) docFreq.set(term, (docFreq.get(term) ?? 0) + 1);
    this.addExact(tool.canonicalName.toLowerCase(), pos);
    this.addExact(tool.toolName.toLowerCase(), pos);
    this.servers.push(tool.serverName.toLowerCase());
    return { weights, length };
  }

  private buildPostings(docs: readonly IndexedDoc[], docFreq: Map<string, number>, avgLen: number): void {
    for (let pos = 0; pos < docs.length; pos += 1) {
      const { weights, length } = docs[pos];
      const norm = K1 * (1 - B + B * (length / avgLen));
      for (const [term, w] of weights) {
        const df = docFreq.get(term) ?? 1;
        const idf = (K1 + 1) * Math.log(1 + (this.tools.length - df + 0.5) / (df + 0.5));
        const entry: [number, number] = [pos, (idf * w) / (w + norm)];
        const list = this.postings.get(term);
        if (list) list.push(entry);
        else this.postings.set(term, [entry]);
      }
    }
  }

  private addExact(name: string, pos: number): void {
    const list = this.exactNames.get(name);
    if (!list) this.exactNames.set(name, [pos]);
    else if (!list.includes(pos)) list.push(pos);
  }

  private scoreTerm(term: string, mult: number, add: (pos: number, delta: number) => void): void {
    const list = this.postings.get(term);
    if (!list) return;
    for (const [pos, weight] of list) add(pos, weight * mult);
  }

  private scoreTypoBucket(term: string, maxDist: number, candidates: readonly string[], add: (pos: number, delta: number) => void): void {
    for (const c of candidates) {
      if (c.startsWith(term)) continue;
      const dist = boundedDistance(term, c, maxDist);
      if (dist <= maxDist) this.scoreTerm(c, TYPO_WEIGHT / (1 + dist), add);
    }
  }

  private scoreSimilar(term: string, add: (pos: number, delta: number) => void): void {
    if (term.length < 2) return;
    const maxDist = term.length >= 6 ? 2 : 1;
    for (const [len, candidates] of this.termsByLength) {
      if (len > term.length) {
        for (const c of candidates) if (c.startsWith(term)) this.scoreTerm(c, PREFIX_WEIGHT, add);
      }
      if (term.length >= 3 && Math.abs(len - term.length) <= maxDist) this.scoreTypoBucket(term, maxDist, candidates, add);
    }
  }

  private scoreTrigrams(terms: readonly string[], add: (pos: number, delta: number) => void): void {
    const wanted = trigrams(terms);
    for (let pos = 0; pos < this.tools.length; pos += 1) {
      const { toolName, serverName, title = "", inputSchema } = this.tools[pos];
      const offered = trigrams(tokenizeMcpSearchText([toolName, serverName, title, ...propertyNames(inputSchema)].join(" ")));
      let shared = 0;
      for (const tg of wanted) if (offered.has(tg)) shared += 1;
      const overlap = shared / (wanted.size + offered.size - shared);
      if (overlap >= MIN_TRIGRAM_OVERLAP) add(pos, overlap / 2);
    }
  }
}

/** Builds a search index over descriptors that no longer change and whose `utf8SchemaBytes` matches their schema. */
export function createMcpSearchIndex<T extends McpSearchableTool>(tools: readonly T[]): McpSearchIndex<T> {
  return new McpSearchIndex(tools);
}

const bytesWithoutScore = new WeakMap<McpToolDescriptor, number>();

function packPlainHit(
  { tool, score }: RankedTool<McpToolDescriptor>,
  remaining: number,
): { hit: SearchHit; bytes: number; complete: boolean; schema: JsonObject; schemaExtraBytes: number } | null {
  const { serverId, serverName, toolName, canonicalName, title, description, inputSchema, riskLevel, policyMode, utf8SchemaBytes } = tool;
  const base: SearchHit = { serverId, serverName, toolName, canonicalName, title, description, riskLevel, policyMode, score, utf8SchemaBytes };
  const scoreBytes = String(score).length;
  let fixed = bytesWithoutScore.get(tool);
  if (fixed === undefined) {
    fixed = utf8ByteLength(JSON.stringify(base)) - scoreBytes;
    bytesWithoutScore.set(tool, fixed);
  }
  const baseBytes = fixed + scoreBytes;
  const schemaExtraBytes = INPUT_SCHEMA_KEY_BYTES + utf8SchemaBytes;
  if (baseBytes <= remaining) return { hit: base, bytes: baseBytes, complete: true, schema: inputSchema, schemaExtraBytes };
  const empty: SearchHit = { ...base, description: "", descriptionTruncated: true };
  const emptyBytes = utf8ByteLength(JSON.stringify(empty));
  if (emptyBytes > remaining) return null;
  let room = remaining - emptyBytes - ELLIPSIS.length;
  while (room > 0) {
    const kept = truncateUtf8Bytes(description, room);
    const hit = { ...empty, description: `${kept.text}${ELLIPSIS}` };
    const bytes = utf8ByteLength(JSON.stringify(hit));
    if (bytes <= remaining) return { hit, bytes, complete: false, schema: inputSchema, schemaExtraBytes };
    room = kept.byteLength - (bytes - remaining);
  }
  return { hit: empty, bytes: emptyBytes, complete: false, schema: inputSchema, schemaExtraBytes };
}

/** Searches an index and packs plain hits first so schemas never drop lower-ranked matches. */
export function searchMcpTools(
  index: McpSearchIndex,
  request: McpRankRequest & { includeSchemas?: boolean; maxBytes?: number },
): McpSearchResult {
  const { includeSchemas = true, limit = DEFAULT_LIMIT } = request;
  const budget = request.maxBytes ?? (includeSchemas ? DEFAULT_SCHEMA_BUDGET_BYTES : Number.POSITIVE_INFINITY);
  const { matches, totalMatches } = index.rank({ ...request, limit });
  const packed: Array<NonNullable<ReturnType<typeof packPlainHit>>> = [];
  const reserve = includeSchemas ? SCHEMA_OMITTED_BYTES : 0;
  let usedBytes = 0;
  let truncated = totalMatches > limit;
  for (const match of matches) {
    const entry = packPlainHit(match, budget - usedBytes - reserve);
    if (!entry) {
      truncated = true;
      continue;
    }
    packed.push(entry);
    usedBytes += entry.bytes + reserve;
    truncated ||= !entry.complete;
  }
  if (includeSchemas) {
    for (const entry of packed) {
      const extra = entry.schemaExtraBytes - SCHEMA_OMITTED_BYTES;
      if (usedBytes + extra <= budget) {
        entry.hit.inputSchema = entry.schema;
        usedBytes += extra;
      } else {
        entry.hit.schemaOmitted = true;
        truncated = true;
      }
    }
  }
  return { items: packed.map((e) => e.hit), totalMatches, usedBytes, maxBytes: Number.isFinite(budget) ? budget : usedBytes, truncated };
}
