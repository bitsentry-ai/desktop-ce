import { isRecord, safeJsonParse } from "../../shared/values";
import type { JsonValue } from "../../shared/json";
import type { RunbookActionRecord } from "./desktop-runbook.types";

/** The store that also protects plugin logins: one key per profile, kept by the operating system. */
export interface RunbookSecretVault {
  sealPayload(recordId: string, value: string): Promise<string>;
  openPayload(recordId: string, value: string): Promise<string>;
}

type SecretSealer = Pick<RunbookSecretVault, "sealPayload">;

const RECORD_ID = "runbook-secret";
const SEALED = /^keyring:v1:(?:[a-z\d+/]{4})*(?:[a-z\d+/]{2}==|[a-z\d+/]{3}=)?$/i;
const TEMPLATE = /(?:<bare>)?(?:\$\{[^{}]*\}|\{\{[^{}]*\}\})/g;
const BARE_TEMPLATE = /([:[,]\s*)(\$\{[^{}"]*\}|\{\{[^{}"]*\}\})(?=\s*[,}\]])/g;
const AUTH_SCHEME = /^(?:Bearer|Basic|Token)\s+/i;
/** Login fields that say as whom and where to connect. Text in any other field is a secret. */
const USER_FIELDS = new Set(["user", "username", "indexuser", "indexusername"]);
const ADDRESS_FIELDS = new Set([
  "url", "baseurl", "apiurl", "indexurl", "apibase", "host", "hostname", "port", "orgslug", "hostkeysha256", "cacertpath", "cacertpem",
]);
const SECRET_IN_ADDRESS = /[@?#]|PRIVATE KEY/;

/** Shorter secrets are only hidden where they stand as a login: replacing "a" or "admin" everywhere would break the run. */
export const MIN_REDACTED_LENGTH = 6;

type ChangeSecret = (secret: string) => Promise<string>;

/** The typed parts of a secret, without template references and the word before a token. */
export function secretParts(value: string): string[] {
  return value.replace(AUTH_SCHEME, "").split(TEMPLATE).filter((part) => /[^\s:]/.test(part));
}

export async function sealSecret(vault: SecretSealer | undefined, value: string): Promise<string> {
  if (SEALED.test(value)) return value;
  if (value.startsWith("keyring:v1:")) throw new Error("A saved secret was changed by hand. Type the whole secret again, then save.");
  if (vault === undefined) throw new Error("Secrets cannot be saved because the system keychain is not available.");
  return vault.sealPayload(RECORD_ID, value);
}

/** Opens a saved secret. Text from before secrets were sealed is refused when it cannot be sealed, like plugin logins. */
export async function openSecret(vault: RunbookSecretVault | undefined, value: string): Promise<string> {
  if (vault === undefined) return value;
  try {
    return await vault.openPayload(RECORD_ID, await sealSecret(vault, value));
  } catch (cause) {
    throw new Error(`A saved secret could not be opened. ${(cause as Error).message} If it stays like this, type the secret again and save it.`, { cause });
  }
}

async function changeField(key: string, value: JsonValue, change: ChangeSecret): Promise<JsonValue> {
  if (Array.isArray(value)) return Promise.all(value.map((item) => changeField(key, item, change)));
  if (isRecord(value)) {
    return Object.fromEntries(await Promise.all(
      Object.entries(value).map(async ([name, item]) => [name, await changeField(name, item, change)] as const),
    ));
  }
  if (typeof value !== "string" || secretParts(value).length === 0) return value;
  const field = key.toLowerCase().replaceAll("_", "");
  const readable = USER_FIELDS.has(field) || (ADDRESS_FIELDS.has(field) && !SECRET_IN_ADDRESS.test(value));
  return readable && !SEALED.test(value) ? value : change(value);
}

/** Changes each secret in a step login where it stands, so the rest stays readable. A login that is not JSON is one secret. */
async function changeSecrets(login: string, change: ChangeSecret): Promise<string> {
  // A template without quotes, as in `"port": ${params.port}`, is only JSON after the run fills it in.
  const parsed = safeJsonParse<JsonValue>(login, null) ?? safeJsonParse<JsonValue>(login.replace(BARE_TEMPLATE, '$1"<bare>$2"'), null);
  if (!isRecord(parsed)) return await changeField("", login, change) as string;
  const changed = await changeField("", parsed, change);
  if (JSON.stringify(changed) === JSON.stringify(parsed)) return login;
  return JSON.stringify(changed, null, 2).replace(/"<bare>([^"]*)"/g, "$1");
}

export async function sealLogin(vault: SecretSealer | undefined, login: string | undefined): Promise<string | undefined> {
  if (login === undefined || login.trim().length === 0) return undefined;
  return changeSecrets(login, (secret) => sealSecret(vault, secret));
}

/** The runbook with its step logins opened for one run, and the secrets that the run must hide. */
export async function openLogins<T extends { actions: RunbookActionRecord[] }>(
  vault: RunbookSecretVault | undefined,
  runbook: T,
): Promise<{ runbook: T; secrets: string[] }> {
  const secrets = new Set<string>();
  const open = async (saved: string) => {
    const secret = await openSecret(vault, saved);
    for (const part of secretParts(secret)) if (part.length >= MIN_REDACTED_LENGTH) secrets.add(part);
    return secret;
  };
  const actions = await Promise.all(runbook.actions.map(async (action) =>
    action.pluginAuth === undefined ? action : { ...action, pluginAuth: await changeSecrets(action.pluginAuth, open) }));
  return { runbook: { ...runbook, actions }, secrets: [...secrets] };
}

/** Replaces every step login in a text, also in JSON that stands as text inside other JSON. An AI can write one as an object. */
function replaceLogins(text: string, replace: (login: JsonValue) => JsonValue | undefined): string {
  if (!text.includes("pluginAuth")) return text;
  const parsed = safeJsonParse<JsonValue>(text, null);
  if (parsed === null) return text;
  return JSON.stringify(parsed, (key, value: JsonValue) => {
    if (key === "pluginAuth") return replace(value);
    return typeof value === "string" ? replaceLogins(value, replace) : value;
  });
}

/** Stored JSON, such as the history of a run or a chat message, without the step logins in it. */
export function withoutLogins(json: string): string;
export function withoutLogins(json: string | undefined): string | undefined;
export function withoutLogins(json: string | undefined): string | undefined {
  return json === undefined ? undefined : replaceLogins(json, () => undefined);
}

/** Seals the step logins anywhere in stored JSON. `sealed` remembers them, because a history repeats the same few. */
export async function sealLoginsIn(
  vault: SecretSealer | undefined,
  json: string,
  sealed = new Map<string, string | undefined>(),
): Promise<string> {
  const logins = new Set<string>();
  replaceLogins(json, (login) => {
    if (typeof login === "string") logins.add(login);
    return login;
  });
  for (const login of logins) {
    if (!sealed.has(login)) sealed.set(login, await sealLogin(vault, login));
  }
  return replaceLogins(json, (login) => typeof login === "string" ? sealed.get(login) : login);
}
