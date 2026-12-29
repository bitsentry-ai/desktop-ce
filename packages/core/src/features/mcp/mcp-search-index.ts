import type { JsonObject } from "../../shared/json";
import { isRecord } from "../../shared/values";
import type { McpToolDescriptor, McpToolRiskLevel } from "./mcp.schemas";
import { truncateUtf8Bytes, utf8ByteLength } from "./utf8-byte-length";

const K1 = 1.2;
const B = 0.75;
const MAX_SHARED_TERMS = 65_536;
const MAX_KEPT_FIELD_CHARS = 64;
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

/** Fields the search index reads; products may use descriptors with more. */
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

/** Splits text into lowercase ASCII words, also at camelCase borders. */
export function tokenizeMcpSearchText(text: string): string[] {
  return text.match(WORD)?.map((word) => word.toLowerCase()) ?? [];
}

/** Gives every word a small number. Indexes share one table, so a word is stored once. */
class TermTable {
  readonly terms: string[] = [];
  private readonly ids = new Map<string, number>();
  private readonly fields = new Map<string, number[]>();

  /** The ids of the words in a text; short texts, such as names, repeat between tools and are kept. */
  idsOf(text: string): number[] {
    const known = this.fields.get(text);
    if (known) return known;
    const ids = tokenizeMcpSearchText(text).map((term) => {
      const id = this.ids.get(term);
      if (id !== undefined) return id;
      this.ids.set(term, this.terms.length);
      return this.terms.push(term) - 1;
    });
    if (text.length <= MAX_KEPT_FIELD_CHARS && this.fields.size < MAX_SHARED_TERMS) this.fields.set(text, ids);
    return ids;
  }
}

/** The words of one tool with their weights, kept as long as the tool itself. */
interface ToolWords {
  table: TermTable;
  terms: number[];
  weights: number[];
  length: number;
}

const wordsOfTools = new WeakMap<McpSearchableTool, ToolWords>();
const weightScratch: number[] = [];
let sharedTable = new TermTable();

function wordsOf(tool: McpSearchableTool, table: TermTable): ToolWords {
  const known = wordsOfTools.get(tool);
  if (known?.table === table) return known;
  const terms: number[] = [];
  let length = 0;
  const add = (text: string, weight: number) => {
    const ids = table.idsOf(text);
    length += weight * ids.length;
    for (const id of ids) {
      if (!weightScratch[id]) terms.push(id);
      weightScratch[id] = (weightScratch[id] ?? 0) + weight;
    }
  };
  add(tool.toolName, 4);
  add(tool.serverName, 3);
  add(tool.title ?? "", 2);
  add(tool.description, 1);
  for (const name of propertyNames(tool.inputSchema)) add(name, 1.5);
  const weights = terms.map((id) => weightScratch[id]);
  for (const id of terms) weightScratch[id] = 0;
  const words = { table, terms, weights, length };
  wordsOfTools.set(tool, words);
  return words;
}

function propertyNames(schema: JsonObject, found: string[] = [], depth = 0): string[] {
  const { properties } = schema;
  if (depth > MAX_PROPERTY_DEPTH || !isRecord(properties)) return found;
  for (const name in properties) {
    found.push(name);
    const child = properties[name];
    if (isRecord(child)) propertyNames(child, found, depth + 1);
  }
  return found;
}

const nameCollator = new Intl.Collator();
const distanceRows = [new Uint16Array(64), new Uint16Array(64)];

/** Edit distance, or `limit + 1` once the words are further apart than the limit. */
function boundedDistance(a: string, b: string, limit: number): number {
  if (b.length >= distanceRows[0].length) {
    distanceRows[0] = new Uint16Array(b.length * 2);
    distanceRows[1] = new Uint16Array(b.length * 2);
  }
  let [previous, current] = distanceRows;
  for (let j = 0; j <= b.length; j += 1) previous[j] = j;
  for (let i = 1; i <= a.length; i += 1) {
    const code = a.charCodeAt(i - 1);
    let best = i;
    current[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const substitution = previous[j - 1] + (code === b.charCodeAt(j - 1) ? 0 : 1);
      const distance = Math.min(previous[j] + 1, current[j - 1] + 1, substitution);
      current[j] = distance;
      if (distance < best) best = distance;
    }
    if (best > limit) return limit + 1;
    [previous, current] = [current, previous];
  }
  return previous[b.length];
}

/** One bit per letter; the ten digits share the six bits that are left. */
function letterMask(term: string): number {
  let mask = 0;
  for (let i = 0; i < term.length; i += 1) {
    const code = term.charCodeAt(i);
    mask |= 1 << (code >= 97 ? code - 97 : 26 + ((code - 48) % 6));
  }
  return mask;
}

function bitCount(mask: number): number {
  let count = 0;
  for (let rest = mask; rest !== 0; rest &= rest - 1) count += 1;
  return count;
}

function trigrams(terms: Iterable<string>): Set<string> {
  const found = new Set<string>();
  for (const term of terms) {
    const padded = `  ${term} `;
    for (let i = 0; i + 3 <= padded.length; i += 1) found.add(padded.slice(i, i + 3));
  }
  return found;
}

/** Ranks MCP tools by exact name, BM25 relevance, prefix, typo distance and shared letters. */
export class McpSearchIndex<T extends McpSearchableTool = McpToolDescriptor> {
  private readonly table: TermTable;
  /** The table ids of the terms in this index; a term is known here by its place in this list. */
  private readonly terms: Int32Array;
  /** Postings of term `t` are the entries from `offsets[t]` to `offsets[t + 1]`. */
  private readonly offsets: Int32Array;
  private readonly postingTools: Int32Array;
  private readonly postingScores: Float32Array;
  private readonly exactNames = new Map<string, number | number[]>();
  private readonly servers: string[] = [];
  private readonly scores: Float64Array;
  private readonly touched: Int32Array;
  private touchedCount = 0;
  private places: Map<string, number> | undefined;
  private nameOrder: Int32Array | undefined;
  private similarity: { masks: Int32Array; byLength: Map<number, number[]> } | undefined;

  constructor(private readonly tools: readonly T[]) {
    if (sharedTable.terms.length >= MAX_SHARED_TERMS) sharedTable = new TermTable();
    this.table = sharedTable;
    const documents: ToolWords[] = [];
    let postings = 0;
    let totalLength = 0;
    for (let position = 0; position < tools.length; position += 1) {
      const tool = tools[position];
      const words = wordsOf(tool, this.table);
      documents.push(words);
      postings += words.terms.length;
      totalLength += words.length;
      const canonicalName = tool.canonicalName.toLowerCase();
      const toolName = tool.toolName.toLowerCase();
      this.addExactName(canonicalName, position);
      if (toolName !== canonicalName) this.addExactName(toolName, position);
      this.servers.push(tool.serverName.toLowerCase());
    }
    const placeById = new Int32Array(this.table.terms.length);
    const terms = new Int32Array(Math.min(postings, placeById.length));
    const counts = new Int32Array(terms.length + 1);
    let termCount = 0;
    for (const document of documents) {
      for (const id of document.terms) {
        if (placeById[id] === 0) {
          terms[termCount++] = id;
          placeById[id] = termCount;
        }
        counts[placeById[id]] += 1;
      }
    }
    this.terms = terms.subarray(0, termCount);
    this.offsets = counts.subarray(0, termCount + 1);
    const rarities = new Float64Array(termCount);
    const next = new Int32Array(termCount);
    for (let term = 0; term < termCount; term += 1) {
      const count = counts[term + 1];
      rarities[term] = (K1 + 1) * Math.log(1 + (tools.length - count + 0.5) / (count + 0.5));
      next[term] = counts[term];
      counts[term + 1] += counts[term];
    }
    this.postingTools = new Int32Array(postings);
    this.postingScores = new Float32Array(postings);
    const averageLength = Math.max(1, totalLength / Math.max(1, tools.length));
    for (let position = 0; position < documents.length; position += 1) {
      const { terms: ids, weights, length } = documents[position];
      const norm = K1 * (1 - B + B * (length / averageLength));
      for (let i = 0; i < ids.length; i += 1) {
        const term = placeById[ids[i]] - 1;
        const entry = next[term]++;
        this.postingTools[entry] = position;
        this.postingScores[entry] = (rarities[term] * weights[i]) / (weights[i] + norm);
      }
    }
    this.scores = new Float64Array(tools.length);
    this.touched = new Int32Array(tools.length);
  }

  /** The best tools, at most `limit` when it is set, and how many matched in total. */
  rank(request: McpRankRequest): { matches: Array<RankedTool<T>>; totalMatches: number } {
    const query = request.query.trim();
    const terms = [...new Set(tokenizeMcpSearchText(query))];
    const server = request.serverName?.trim().toLowerCase();
    const isAllowed = (position: number) =>
      (!server || this.servers[position] === server) &&
      (request.readOnlyOnly !== true || this.tools[position].riskLevel === "read");
    if (terms.length === 0) return this.listAll(isAllowed, request.limit);
    for (const term of terms) this.addRelevance(this.placeOf(term), 1);
    const exact = this.exactNames.get(query.toLowerCase()) ?? [];
    for (const position of typeof exact === "number" ? [exact] : exact) this.addScore(position, EXACT_NAME_BONUS);
    if (this.countMatches(isAllowed) < (request.limit ?? DEFAULT_LIMIT)) {
      for (const term of terms) this.addSimilarTerms(term);
    }
    if (this.countMatches(isAllowed) === 0) {
      this.clearScores();
      this.addSharedLetterScores(terms);
    }
    return this.takeBest(isAllowed, request.limit);
  }

  private addExactName(name: string, position: number): void {
    const known = this.exactNames.get(name);
    if (known === undefined) this.exactNames.set(name, position);
    else if (typeof known === "number") this.exactNames.set(name, [known, position]);
    else known.push(position);
  }

  private termText(term: number): string {
    return this.table.terms[this.terms[term]];
  }

  private placeOf(word: string): number | undefined {
    this.places ??= new Map(Array.from(this.terms, (id, place) => [this.table.terms[id], place]));
    return this.places.get(word);
  }

  private addScore(position: number, score: number): void {
    if (this.scores[position] === 0) this.touched[this.touchedCount++] = position;
    this.scores[position] += score;
  }

  private addRelevance(term: number | undefined, multiplier: number): void {
    if (term === undefined) return;
    const end = this.offsets[term + 1];
    for (let entry = this.offsets[term]; entry < end; entry += 1) {
      this.addScore(this.postingTools[entry], this.postingScores[entry] * multiplier);
    }
  }

  private countMatches(isAllowed: (position: number) => boolean): number {
    let count = 0;
    for (let i = 0; i < this.touchedCount; i += 1) {
      if (roundScore(this.scores[this.touched[i]]) > 0 && isAllowed(this.touched[i])) count += 1;
    }
    return count;
  }

  private clearScores(): void {
    for (let i = 0; i < this.touchedCount; i += 1) this.scores[this.touched[i]] = 0;
    this.touchedCount = 0;
  }

  /** Empties the scratch buffers into a sorted list; keeps only the best `limit` while it scans. */
  private takeBest(isAllowed: (position: number) => boolean, limit = Number.POSITIVE_INFINITY) {
    const order = this.positionsByName();
    const best: Array<{ position: number; score: number }> = [];
    let totalMatches = 0;
    for (let i = 0; i < this.touchedCount; i += 1) {
      const position = this.touched[i];
      const score = roundScore(this.scores[position]);
      if (score <= 0 || !isAllowed(position)) continue;
      totalMatches += 1;
      const isBefore = (other: { position: number; score: number }) =>
        score > other.score || (score === other.score && order[position] < order[other.position]);
      if (best.length >= limit && !isBefore(best[best.length - 1])) continue;
      let low = 0;
      let high = best.length;
      while (low < high) {
        const middle = (low + high) >> 1;
        if (isBefore(best[middle])) high = middle;
        else low = middle + 1;
      }
      best.splice(low, 0, { position, score });
      if (best.length > limit) best.pop();
    }
    this.clearScores();
    return { matches: best.map(({ position, score }) => ({ tool: this.tools[position], score })), totalMatches };
  }

  private listAll(isAllowed: (position: number) => boolean, limit?: number) {
    const order = this.positionsByName();
    const allowed = [...this.tools.keys()].filter(isAllowed).sort((a, b) => order[a] - order[b]);
    const matches = allowed.slice(0, limit).map((position) => ({ tool: this.tools[position], score: 0 }));
    return { matches, totalMatches: allowed.length };
  }

  /** Alphabetical rank of every tool, so that equal scores compare without comparing text. */
  private positionsByName(): Int32Array {
    if (this.nameOrder) return this.nameOrder;
    const sorted = [...this.tools.keys()].sort((a, b) =>
      nameCollator.compare(this.tools[a].canonicalName, this.tools[b].canonicalName),
    );
    const order = new Int32Array(sorted.length);
    sorted.forEach((position, rank) => {
      order[position] = rank;
    });
    this.nameOrder = order;
    return order;
  }

  private similarityTables() {
    if (this.similarity) return this.similarity;
    const byLength = new Map<number, number[]>();
    const masks = new Int32Array(this.terms.length);
    for (let term = 0; term < masks.length; term += 1) {
      const text = this.termText(term);
      masks[term] = letterMask(text);
      const sameLength = byLength.get(text.length);
      if (sameLength) sameLength.push(term);
      else byLength.set(text.length, [term]);
    }
    this.similarity = { masks, byLength };
    return this.similarity;
  }

  private addSimilarTerms(term: string): void {
    if (term.length < 2) return;
    const { byLength } = this.similarityTables();
    const mask = letterMask(term);
    const maxDistance = term.length >= 6 ? 2 : 1;
    for (const [length, candidates] of byLength) {
      if (length > term.length) this.addExtensions(term, mask, candidates);
      if (term.length < 3 || Math.abs(length - term.length) > maxDistance) continue;
      for (const id of candidates) this.addTypo(term, mask, id, maxDistance);
    }
  }

  private addExtensions(term: string, mask: number, candidates: readonly number[]): void {
    const { masks } = this.similarityTables();
    for (const id of candidates) {
      if ((mask & ~masks[id]) === 0 && this.termText(id).startsWith(term)) this.addRelevance(id, PREFIX_WEIGHT);
    }
  }

  private addTypo(term: string, mask: number, id: number, maxDistance: number): void {
    const other = this.similarityTables().masks[id];
    if (bitCount(mask & ~other) > maxDistance || bitCount(other & ~mask) > maxDistance) return;
    const candidate = this.termText(id);
    if (candidate.startsWith(term)) return;
    const distance = boundedDistance(term, candidate, maxDistance);
    if (distance <= maxDistance) this.addRelevance(id, TYPO_WEIGHT / (1 + distance));
  }

  private addSharedLetterScores(terms: readonly string[]): void {
    const wanted = trigrams(terms);
    this.tools.forEach(({ toolName, serverName, title = "", inputSchema }, position) => {
      const names = [toolName, serverName, title, ...propertyNames(inputSchema)];
      const offered = trigrams(tokenizeMcpSearchText(names.join(" ")));
      let shared = 0;
      for (const trigram of wanted) if (offered.has(trigram)) shared += 1;
      const overlap = shared / (wanted.size + offered.size - shared);
      if (overlap >= MIN_TRIGRAM_OVERLAP) this.addScore(position, overlap / 2);
    });
  }
}

function roundScore(score: number): number {
  return Math.round(score * 1_000) / 1_000;
}

/** Builds a search index over descriptors that no longer change and whose `utf8SchemaBytes` matches their schema. */
export function createMcpSearchIndex<T extends McpSearchableTool>(tools: readonly T[]): McpSearchIndex<T> {
  return new McpSearchIndex(tools);
}

const bytesWithoutScore = new WeakMap<McpToolDescriptor, number>();

function jsonBytes(value: Partial<SearchHit>): number {
  return utf8ByteLength(JSON.stringify(value));
}

function packHit(
  { tool, score }: RankedTool<McpToolDescriptor>,
  includeSchemas: boolean,
  remaining: number,
): { hit: SearchHit; bytes: number; complete: boolean } | null {
  const { serverId, serverName, toolName, canonicalName, title, description, inputSchema } = tool;
  const { riskLevel, policyMode, utf8SchemaBytes } = tool;
  const identity = { serverId, serverName, toolName, canonicalName, title, description };
  const base: SearchHit = { ...identity, riskLevel, policyMode, score, utf8SchemaBytes };
  const scoreBytes = String(score).length;
  let fixedBytes = bytesWithoutScore.get(tool);
  if (fixedBytes === undefined) {
    fixedBytes = jsonBytes(base) - scoreBytes;
    bytesWithoutScore.set(tool, fixedBytes);
  }
  const baseBytes = fixedBytes + scoreBytes;
  const withSchema = baseBytes + INPUT_SCHEMA_KEY_BYTES + utf8SchemaBytes;
  if (includeSchemas && withSchema <= remaining) {
    base.inputSchema = inputSchema;
    return { hit: base, bytes: withSchema, complete: true };
  }
  if (includeSchemas) base.schemaOmitted = true;
  const plainBytes = baseBytes + (includeSchemas ? SCHEMA_OMITTED_BYTES : 0);
  if (plainBytes <= remaining) return { hit: base, bytes: plainBytes, complete: !includeSchemas };
  const empty: SearchHit = { ...base, description: "", descriptionTruncated: true };
  const emptyBytes = jsonBytes(empty);
  if (emptyBytes > remaining) return null;
  let room = remaining - emptyBytes - ELLIPSIS.length;
  while (room > 0) {
    const kept = truncateUtf8Bytes(description, room);
    const hit = { ...empty, description: `${kept.text}${ELLIPSIS}` };
    const bytes = jsonBytes(hit);
    if (bytes <= remaining) return { hit, bytes, complete: false };
    room = kept.byteLength - (bytes - remaining);
  }
  return { hit: empty, bytes: emptyBytes, complete: false };
}

/** Searches an index and packs the best hits into a hard byte budget. */
export function searchMcpTools(
  index: McpSearchIndex,
  request: McpRankRequest & { includeSchemas?: boolean; maxBytes?: number },
): McpSearchResult {
  const { includeSchemas = false, limit = DEFAULT_LIMIT } = request;
  const budget = request.maxBytes ?? (includeSchemas ? DEFAULT_SCHEMA_BUDGET_BYTES : Number.POSITIVE_INFINITY);
  const { matches, totalMatches } = index.rank({ ...request, limit });
  const items: SearchHit[] = [];
  let usedBytes = 0;
  let truncated = totalMatches > limit;
  for (const match of matches) {
    const packed = packHit(match, includeSchemas, budget - usedBytes);
    if (!packed) {
      truncated = true;
      continue;
    }
    items.push(packed.hit);
    usedBytes += packed.bytes;
    truncated ||= !packed.complete;
  }
  return { items, totalMatches, usedBytes, maxBytes: Number.isFinite(budget) ? budget : usedBytes, truncated };
}
