import { isJsonInputObject } from "../../shared/json";
import { RunbookProposalValidationError, withoutHiddenCharacters } from "./authoring";
import type { RunbookActionRecord, RunbookRecord } from "./desktop-runbook.types";

const HIDDEN = "[hidden]";
const HIDDEN_MARK = /(?:\[|%5B)(?:hidden|redacted)/i;
const HARMLESS_HEADER_NAME = /^(?:accept(?:-charset|-encoding|-language)?|cache-control|content-type|user-agent)$/i;
const REFERENCE_ONLY = /^(?:(?:bearer|basic|token)\s+)?(?:\{\{[^{}]+\}\}|\$\{[^{}]+\})$/i;
const URL_PARAMETER = /(?<=[?&#])([^=&#?]+)=([^&#?]+)/g;
const SECRET_URL_PARAMETER_NAMES = [
  "auth(?!or(?!i))", "bearer", "^code$", "cookie", "credential", "csrf", "jwt", "key(?!word)", "passw", "pwd", "secret", "session", "signature", "token", "xsrf",
  "(?:^|[-_])(?:hmac|nonce|sid|sig|ticket)(?:[-_]|$)",
];
const SECRET_URL_PARAMETER_NAME = new RegExp(SECRET_URL_PARAMETER_NAMES.join("|"), "i");

const SECRET_URL_PARTS = [
  /(?<=:\/\/)[^/?#@]+(?=@)/g,
  /(?<=[/.@]hooks\.slack\.com\/(?:services|workflows|triggers)\/)[^?#&]+/gi,
  /(?<=[/.@]discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/)[^?#&]+/gi,
  /(?<=\/bot)(?:\d+:[^/?#]+|\[hidden\])/g,
];

const URL_ADDRESS = /^(?<scheme>[^\\/?#]*:\/\/)?(?:(?<login>[^\\/?#]*)@)?(?<host>[^\\/?#@]+)(?<slashes>[\\/]\s*[\\/])?/;

function holdsSecret(header: unknown): header is { key: string; value: string } {
  return isJsonInputObject(header) && typeof header.key === "string" && typeof header.value === "string" &&
    !HARMLESS_HEADER_NAME.test(header.key) && !REFERENCE_ONLY.test(header.value.trim());
}

export function hideUrlSecrets(url: string): string {
  const visible = url.replace(URL_PARAMETER, (parameter, name: string, value: string) => {
    const secret = SECRET_URL_PARAMETER_NAME.test(name) && !REFERENCE_ONLY.test(value.trim());
    return secret ? `${name}=${HIDDEN}` : parameter;
  });
  return SECRET_URL_PARTS.reduce((text, part) => text.replace(part, (value) => (REFERENCE_ONLY.test(value) ? value : HIDDEN)), visible);
}

/** JSON of runbooks or run steps as a model may see it: no step login, and no typed-in header or URL value that can be a secret. */
export function stringifyForModel(value: unknown): string {
  return JSON.stringify(value, (key, item: unknown) => {
    if (key === "pluginAuth" && typeof item === "string" && item !== "") return HIDDEN;
    if ((key === "url" || key === "urlTemplate") && typeof item === "string") return hideUrlSecrets(item);
    if ((key === "headers" || key === "headersTemplate") && Array.isArray(item)) {
      return item.map((header: unknown) => (holdsSecret(header) ? { ...header, value: HIDDEN } : header));
    }
    return item;
  }, 2);
}

/** Whether a request still goes to the server that the saved secrets are for. Compares text, so an address that is not clear counts as another one. */
function keepsAddress(proposed = "", saved = ""): boolean {
  if (proposed === saved) return true;
  const next = URL_ADDRESS.exec(proposed)?.groups;
  const before = URL_ADDRESS.exec(saved)?.groups;
  if (next?.scheme !== before?.scheme || next?.host === undefined || next.host !== before?.host) return false;
  if (next.host.split("{").length !== next.host.split("}").length) return false;
  const sameLogin = next.login === before.login;
  if (next.scheme !== undefined) return sameLogin || !next.login?.includes("{");
  return sameLogin && /^[{$].*[^:\s]$/.test(next.host) && next.slashes === undefined && before.slashes === undefined;
}

function keptFields(proposed: RunbookActionRecord, earlier: RunbookActionRecord | undefined): Partial<RunbookActionRecord> {
  if (proposed.type === "http" && earlier?.type === "http") {
    const sendsBody = (proposed.method ?? earlier.method ?? "GET") !== "GET";
    return { url: earlier.url, method: earlier.method, headers: earlier.headers, body: sendsBody ? earlier.body : undefined };
  }
  if (proposed.type !== "plugin" || earlier?.pluginId !== proposed.pluginId || earlier?.pluginActionId !== proposed.pluginActionId) return {};
  return { pluginInput: earlier?.pluginInput, pluginAuth: earlier?.pluginAuth };
}

/** Puts back what `stringifyForModel` hid or a model left out, when a model sends a step back. The first of `versions` that has the step decides. Refuses instead of guessing. */
export function restoreHiddenValues(proposed: RunbookActionRecord, stepId: string, versions: Array<RunbookRecord | undefined>): RunbookActionRecord {
  const earlier = versions.map((version) => version?.actions.find(({ id }) => id === stepId)).find((step) => step !== undefined);
  const kept = keptFields(proposed, earlier);
  const action = { ...kept, ...withoutHiddenCharacters(proposed) };
  const leavesOut = (proposed.headers === undefined && kept.headers?.length) || (proposed.body === undefined && kept.body);
  const restore = (field: string, value: string, original: string | undefined): string => {
    if (!HIDDEN_MARK.test(value)) return value;
    if (value === HIDDEN && original !== undefined) return original;
    throw new RunbookProposalValidationError(
      `Step "${action.title}" has "${HIDDEN}" in its ${field}. Only the whole value "${HIDDEN}" keeps a value, and only when an earlier version of the step has one. Headers with the same name must all be sent back. Otherwise use a global variable or a secure parameter.`,
    );
  };
  const withParameters = action.url?.replace(URL_PARAMETER, (parameter, name: string, value: string) => {
    const saved = [...(earlier?.url ?? "").matchAll(URL_PARAMETER)].filter(([, savedName]) => savedName === name);
    const original = saved.length === 1 ? saved[0][2] : undefined;
    return value !== HIDDEN ? parameter : `${name}=` + restore(`URL parameter "${name}"`, value, original);
  });
  const url = withParameters && SECRET_URL_PARTS.reduce((text, part) => {
    const saved = earlier?.url?.match(part);
    return text.replace(part, (value) => restore("URL", value, saved?.length === 1 ? saved[0] : undefined));
  }, withParameters);
  if (url !== undefined) restore("URL", url, undefined);
  if (earlier !== undefined && !keepsAddress(url, earlier.url) && (leavesOut || HIDDEN_MARK.test(JSON.stringify([action.url, action.headers])))) {
    throw new RunbookProposalValidationError(
      `Step "${action.title}" goes to another scheme, host or port than before, or has a new variable in front of the host. Its saved headers, body and "${HIDDEN}" values are not kept, because they must not go to another server. Write the start of the URL exactly as before, or send the headers, the body and the secret parts of the URL again, with [] or "" for none. For a secret, use a global variable or a secure parameter.`,
    );
  }
  const headers = action.headers?.map((header, _index, all) => {
    const sameName = ({ key }: { key: string }) => key.toLowerCase() === header.key.toLowerCase();
    const marks = all.filter((other) => sameName(other) && other.value === HIDDEN);
    const saved = earlier?.headers?.filter((other) => sameName(other) && holdsSecret(other));
    const original = saved?.length === marks.length ? saved[marks.indexOf(header)]?.value : undefined;
    return { ...header, value: restore(`header "${header.key}"`, header.value, original) };
  });
  const pluginAuth = action.pluginAuth && restore("pluginAuth", action.pluginAuth, earlier?.pluginId === action.pluginId ? earlier?.pluginAuth : undefined);
  return { ...action, url, headers, pluginAuth };
}
