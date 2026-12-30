import { isJsonInputObject, type JsonInputValue } from "../../shared/json";
import { RunbookProposalValidationError, withoutHiddenCharacters } from "./authoring";
import type { RunbookActionRecord, RunbookExecutionRecord, RunbookExecutionStepRecord, RunbookRecord } from "./desktop-runbook.types";
import { SecureRedactor } from "./redactor";

const HIDDEN = "[hidden]";
const HIDDEN_MARK = /(?:\[|%5B)(?:hidden|redacted)/i;
const HARMLESS_HEADER_NAME = /^(?:accept(?:-charset|-encoding|-language)?|cache-control|content-type|user-agent)$/i;
const REFERENCE_ONLY = /^(?:(?:bearer|basic|token)\s+)?(?:\{\{[^{}]+\}\}|\$\{[^{}]+\})$/i;
const LOGIN_VALUE = /^(?:bearer|basic|digest)\s+\S/i;
const FILLED_IN_OR_HIDDEN = /\{\{[^{}]+\}\}|\$\{[^{}]+\}|\[(?:secure(?:-global)?:[^\]]*|hidden)\]/g;
const URL_PARAMETER = /(?<=[?&#])([^=&#?]+)=([^&#?]+)/g;
const SECRET_FIELD_NAMES = [
  "auth(?!or(?!i))", "bearer", "^code$", "cookie", "credential", "csrf", "jwt", "key(?!word)", "passw", "pwd", "secret", "session", "signature", "token", "xsrf",
  "(?:^|[-_])(?:hmac|nonce|sid|sig|ticket)(?:[-_]|$)",
];
const SECRET_FIELD_NAME = new RegExp(SECRET_FIELD_NAMES.join("|"), "i");

const SECRET_URL_PARTS = [
  /(?<=:\/\/)[^/?#@]+(?=@)/g,
  /(?<=[/.@]hooks\.slack\.com\/(?:services|workflows|triggers)\/)[^?#&]+/gi,
  /(?<=[/.@]discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/)[^?#&]+/gi,
  /(?<=\/bot)(?:\d+:[^/?#]+|\[hidden\])/g,
];

const SHORTEST_VALUE_RARE_IN_ORDINARY_TEXT = 6;

const URL_ADDRESS = /^(?<scheme>[^\\/?#]*:\/\/)?(?:(?<login>[^\\/?#]*)@)?(?<host>[^\\/?#@]+)(?<slashes>[\\/]\s*[\\/])?/;

function holdsSecret<T>(header: T): header is T & { key: string; value: string } {
  return isJsonInputObject(header) && typeof header.key === "string" && typeof header.value === "string" &&
    !HARMLESS_HEADER_NAME.test(header.key) && !REFERENCE_ONLY.test(header.value.trim());
}

function isLogin(header: { key: string; value: string }): boolean {
  return SECRET_FIELD_NAME.test(header.key) || LOGIN_VALUE.test(header.value.trim());
}

/** Hides logins, webhook paths and token-like query values. `found` gets each hidden value. */
export function hideUrlSecrets(url: string, found: string[] = []): string {
  const hide = (value: string): string => {
    if (REFERENCE_ONLY.test(value.trim())) return value;
    found.push(value);
    return HIDDEN;
  };
  const visible = url.replace(URL_PARAMETER, (parameter, name: string, value: string) =>
    SECRET_FIELD_NAME.test(name) ? `${name}=${hide(value)}` : parameter,
  );
  return SECRET_URL_PARTS.reduce((text, part) => text.replace(part, hide), visible);
}

function headerSecrets(header: unknown): string[] {
  if (!holdsSecret(header) || !isLogin(header)) return [];
  const value = header.value.trim();
  if (/cookie/i.test(header.key)) return value.split(";").map((pair) => pair.trim().replace(/(?:^[^=]*="?)|(?:"$)/g, ""));
  const token = value.replace(/(?:^\S+\s+(?:token="?)?)|(?:"$)/gi, "");
  if (!/^basic\s+[^[]/i.test(value)) return [value, token];
  const login = Buffer.from(token, "base64").toString();
  return [value, token, login, login.slice(login.indexOf(":") + 1), login.replace(/:$/, "")];
}

/** The forms in which an answer or a later step can repeat a secret that a request sent. */
function repeatedForms(sent: string[]): string[] {
  return sent
    .flatMap((value) => [value.trim(), (new URLSearchParams(`value=${value.replaceAll("&", "%26")}`).get("value") ?? "").trim()])
    .filter((value) => value.length >= SHORTEST_VALUE_RARE_IN_ORDINARY_TEXT && !/\[secure|^(?:bearer|digest|negotiate)$/i.test(value))
    .flatMap((value) => {
      const json = JSON.stringify(value).slice(1, -1);
      return [value, json, json.replaceAll("/", "\\/"), encodeURIComponent(value)];
    });
}

function sentLogins({ input }: RunbookExecutionStepRecord): string[] {
  return Array.isArray(input?.headers) ? input.headers.flatMap(headerSecrets) : [];
}

function sentSecrets(step: RunbookExecutionStepRecord): string[] {
  const sent = sentLogins(step);
  if (typeof step.input?.url === "string") hideUrlSecrets(step.input.url, sent);
  return repeatedForms(sent);
}

function hideTypedLogin(header: JsonInputValue): JsonInputValue {
  if (!holdsSecret(header) || !isLogin(header)) return header;
  const typed = header.value.replace(/^\s*(?:bearer|basic|digest|token)\s+/i, "").replace(FILLED_IN_OR_HIDDEN, "");
  return /[^\s:]/.test(typed) ? { key: header.key, value: HIDDEN } : header;
}

/**
 * A run as it is shown and saved: no typed-in login in the headers of a step, also when an answer or a later step repeats it.
 * The parameter values stay as they are, because a new run can start with them.
 */
export function withoutTypedLogins<T extends RunbookExecutionRecord>(run: T): T {
  const derivedValues = [...new Set(run.steps.flatMap((step) => repeatedForms(sentLogins(step))))];
  const redactor = new SecureRedactor([{ key: "request", redaction: HIDDEN, derivedValues }]);
  const steps = run.steps.map((step) => {
    const { output, error, metadata, structuredOutput, streamDeltas } = step;
    const input = step.input && { ...step.input };
    for (const field of ["headers", "headersTemplate"]) {
      const headers = input?.[field];
      if (input !== undefined && Array.isArray(headers)) input[field] = headers.map(hideTypedLogin);
    }
    return { ...step, ...redactor.redact({ input, output, error, metadata, structuredOutput, streamDeltas }) };
  });
  return { ...run, steps };
}

/** The copy of the runbook that a run saves: no typed-in login in the headers of a step, also when another step repeats it. References stay readable. */
export function stringifyRunContext(context: unknown): string {
  const typed: string[] = [];
  const json = JSON.stringify(context, (key, item: unknown) => {
    if (key !== "headers" || !Array.isArray(item)) return item;
    return item.map((header: JsonInputValue) => {
      const shown = hideTypedLogin(header);
      if (shown !== header) typed.push(...headerSecrets(header).filter((value) => !REFERENCE_ONLY.test(value)));
      return shown;
    });
  });
  const derivedValues = [...new Set(repeatedForms(typed))];
  if (derivedValues.length === 0) return json;
  return JSON.stringify(new SecureRedactor([{ key: "request", redaction: HIDDEN, derivedValues }]).redact(JSON.parse(json) as unknown));
}

/** JSON of runbooks or run steps as a model may see it: no step login, and no typed-in header or URL value that can be a secret. */
export function stringifyForModel(value: unknown): string {
  return JSON.stringify(value, (key, item: unknown) => {
    if (key === "connectorAuth" && typeof item === "string" && item !== "") return HIDDEN;
    if ((key === "url" || key === "urlTemplate") && typeof item === "string") return hideUrlSecrets(item);
    if ((key === "headers" || key === "headersTemplate") && Array.isArray(item)) {
      return item.map((header: unknown) => (holdsSecret(header) ? { ...header, value: HIDDEN } : header));
    }
    return item;
  }, 2);
}

/** Run steps as a model may see them: no typed-in secret in the step input, also when an answer or a later step repeats it. */
export function modelVisibleSteps(steps: RunbookExecutionStepRecord[]): RunbookExecutionStepRecord[] {
  const derivedValues = [...new Set(steps.flatMap(sentSecrets))];
  const redactor = new SecureRedactor([{ key: "request", redaction: HIDDEN, derivedValues }]);
  return steps.map((step) => {
    const { output, error, metadata, structuredOutput } = step;
    const parsed: unknown = JSON.parse(stringifyForModel(step.input ?? null));
    const input = isJsonInputObject(parsed) ? parsed : undefined;
    return { ...step, ...redactor.redact({ input, output, error, metadata, structuredOutput }) };
  });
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
  if (proposed.type !== "connector" || earlier?.connectorId !== proposed.connectorId || earlier?.connectorActionId !== proposed.connectorActionId) return {};
  return { connectorInput: earlier?.connectorInput, connectorAuth: earlier?.connectorAuth };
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
  const connectorAuth = action.connectorAuth && restore("connectorAuth", action.connectorAuth, earlier?.connectorId === action.connectorId ? earlier?.connectorAuth : undefined);
  return { ...action, url, headers, connectorAuth };
}
