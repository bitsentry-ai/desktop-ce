import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const SOURCE_URL =
  "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";
const OUTPUT_PATH = path.join(
  import.meta.dirname,
  "..",
  "src",
  "features",
  "agent-usage",
  "agent-model-prices.generated.ts",
);
const FIRST_PARTY_PROVIDERS = new Set(["anthropic", "openai", "moonshot", "deepseek", "xai", "gemini", "zai"]);
const LITELLM_PROVIDERS = new Set([...FIRST_PARTY_PROVIDERS, "opencode", "opencode_go"]);
const PRICED_MODES = new Set(["chat", "responses"]);
const TIER_PATTERN = /^input_cost_per_token_above_(\d+)k_tokens$/;

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
type JsonRecord = { [key: string]: JsonValue };

interface ModelPriceTier {
  thresholdTokens: number;
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  cacheWrite1h?: number;
}

interface ModelPrice {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  cacheWrite1h?: number;
  tiers?: ModelPriceTier[];
}

function isRecord(value: JsonValue | undefined): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rate(entry: JsonRecord, key: string): number | undefined {
  const value = entry[key];
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  return undefined;
}

function readTiers(entry: JsonRecord, baseOutput: number): ModelPriceTier[] | undefined {
  const thresholds = Object.keys(entry)
    .map((key) => TIER_PATTERN.exec(key)?.[1])
    .filter((value): value is string => value !== undefined)
    .map(Number)
    .sort((left, right) => right - left);
  const tiers: ModelPriceTier[] = [];
  for (const threshold of thresholds) {
    const suffix = `_above_${String(threshold)}k_tokens`;
    const input = rate(entry, `input_cost_per_token${suffix}`);
    if (input === undefined) continue;
    tiers.push({
      thresholdTokens: threshold * 1000,
      input,
      output: rate(entry, `output_cost_per_token${suffix}`) ?? baseOutput,
      cacheRead: rate(entry, `cache_read_input_token_cost${suffix}`),
      cacheWrite: rate(entry, `cache_creation_input_token_cost${suffix}`),
      cacheWrite1h: rate(entry, `cache_creation_input_token_cost_above_1hr${suffix}`),
    });
  }
  return tiers.length === 0 ? undefined : tiers;
}

function readPrice(entry: JsonRecord): ModelPrice | undefined {
  const litellmProvider = entry.litellm_provider;
  const mode = entry.mode;
  if (typeof litellmProvider !== "string" || !LITELLM_PROVIDERS.has(litellmProvider)) return undefined;
  if (typeof mode !== "string" || !PRICED_MODES.has(mode)) return undefined;
  const input = rate(entry, "input_cost_per_token");
  const output = rate(entry, "output_cost_per_token");
  if (input === undefined || output === undefined) return undefined;
  return {
    input,
    output,
    cacheRead: rate(entry, "cache_read_input_token_cost"),
    cacheWrite: rate(entry, "cache_creation_input_token_cost"),
    cacheWrite1h: rate(entry, "cache_creation_input_token_cost_above_1hr"),
    tiers: readTiers(entry, output),
  };
}

interface AliasCandidate {
  price: ModelPrice | null;
  firstParty: boolean;
}

function addBareAliases(prices: Record<string, ModelPrice>, providers: Map<string, string>): void {
  const candidates = new Map<string, AliasCandidate>();
  for (const [modelId, price] of Object.entries(prices)) {
    const slash = modelId.lastIndexOf("/");
    if (slash === -1) continue;
    const alias = modelId.slice(slash + 1);
    if (alias === "" || Object.hasOwn(prices, alias)) continue;
    const firstParty = FIRST_PARTY_PROVIDERS.has(providers.get(modelId) ?? "");
    const held = candidates.get(alias);
    if (held === undefined || (firstParty && !held.firstParty)) {
      candidates.set(alias, { price, firstParty });
    } else if (held.firstParty === firstParty && JSON.stringify(held.price) !== JSON.stringify(price)) {
      candidates.set(alias, { price: null, firstParty });
    }
  }
  for (const [alias, candidate] of candidates) {
    if (candidate.price !== null) prices[alias] = candidate.price;
  }
}

function main(): void {
  const [inputPath, generatedAt] = process.argv.slice(2);
  if (inputPath === undefined || generatedAt === undefined || Number.isNaN(Date.parse(generatedAt))) {
    throw new Error(
      "Usage: node scripts/generate-agent-model-prices.ts <model_prices_and_context_window.json> <fetch date as ISO 8601>",
    );
  }
  const parsed: JsonValue = JSON.parse(readFileSync(inputPath, "utf8"));
  if (!isRecord(parsed)) throw new Error(`${inputPath} is not a JSON object of model prices`);
  const prices: Record<string, ModelPrice> = {};
  const providers = new Map<string, string>();
  for (const modelId of Object.keys(parsed).sort()) {
    const entry = parsed[modelId];
    if (!isRecord(entry)) continue;
    const price = readPrice(entry);
    if (price === undefined) continue;
    prices[modelId] = price;
    if (typeof entry.litellm_provider === "string") providers.set(modelId, entry.litellm_provider);
  }
  addBareAliases(prices, providers);
  const sorted = Object.fromEntries(Object.keys(prices).sort().map((modelId) => [modelId, prices[modelId]]));
  const body = [
    'import type { AgentModelPriceTable } from "./agent-usage-pricing";',
    "",
    "/** Generated by scripts/generate-agent-model-prices.ts. Rates are USD per token at list price. */",
    "export const AGENT_MODEL_PRICES: AgentModelPriceTable = {",
    `  source: ${JSON.stringify(SOURCE_URL)},`,
    `  generatedAt: ${JSON.stringify(new Date(generatedAt).toISOString())},`,
    `  models: ${JSON.stringify(sorted, null, 2).replaceAll("\n", "\n  ")},`,
    "};",
    "",
  ].join("\n");
  writeFileSync(OUTPUT_PATH, body);
  process.stdout.write(`Wrote ${String(Object.keys(sorted).length)} model prices to ${OUTPUT_PATH}\n`);
}

main();
