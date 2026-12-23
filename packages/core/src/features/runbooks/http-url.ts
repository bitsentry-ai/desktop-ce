import { z } from "zod";

const ALLOWED_PROTOCOLS = new Set(["http:", "https:"]);
const BLOCKED_HOSTS = new Set([
  "localhost",
  "localhost.localdomain",
  "localhost4.localdomain4",
  "localhost6.localdomain6",
  "host.docker.internal",
  "kubernetes.docker.internal",
  "metadata.google.internal",
  "metadata.goog",
  "instance-data.ec2.internal",
  "metadata.tencentyun.com",
]);
const SCHEME_PATTERN = /^[a-z][a-z0-9+.-]*$/i;
const TEMPLATE_TOKEN_PATTERN = /\{\{[^{}]+\}\}|\$\{[^{}]+\}/g;
const DNS_LABEL_PATTERN = /^[a-z0-9_-]+$/;
const NON_DIGIT_DNS_CHAR_PATTERN = /[a-z_-]/;
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);
const MAX_HTTP_REDIRECTS = 5;
const SENSITIVE_HEADER_NAME_PARTS = ["auth", "token", "secret", "key", "cookie"];
const HOST_NOT_ALLOWED = "HTTP action URL host is not allowed";

interface SplitUrlAuthority {
  scheme: string;
  authority: string;
}

/** Options controlling template handling during HTTP runbook URL validation. */
export interface RunbookHttpUrlValidationOptions {
  allowTemplates?: boolean;
}

/** Request options for validated HTTP runbook requests with safe redirect handling. */
export interface ValidatedRunbookHttpInit {
  method: string;
  headers?: HeadersInit;
  body?: string;
  signal?: AbortSignal;
}

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function stripSingleTrailingDot(value: string): string {
  if (value.endsWith(".")) {
    return value.slice(0, -1);
  }
  return value;
}

function splitUrlAuthority(value: string): SplitUrlAuthority | null {
  const separatorIndex = value.indexOf("://");
  if (separatorIndex <= 0) return null;
  const scheme = value.slice(0, separatorIndex);
  if (!SCHEME_PATTERN.test(scheme)) return null;

  const afterSeparator = value.slice(separatorIndex + 3);
  let authorityEnd = afterSeparator.length;
  for (let index = 0; index < afterSeparator.length; index += 1) {
    const ch = afterSeparator[index];
    if (ch === "/" || ch === "?" || ch === "#" || ch === "\\") {
      authorityEnd = index;
      break;
    }
  }
  return { scheme, authority: afterSeparator.slice(0, authorityEnd) };
}

function parseIpv4Octets(
  host: string,
): readonly [number, number, number, number] | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const value = Number.parseInt(part, 10);
    if (value < 0 || value > 255) return null;
    octets.push(value);
  }
  return [octets[0], octets[1], octets[2], octets[3]];
}

function isCloudMetadataIpv4(
  octets: readonly [number, number, number, number],
): boolean {
  const [first, second, third, fourth] = octets;
  if (first === 169 && second === 254) return true;
  if (first === 100 && second === 100 && third === 100 && fourth === 200) {
    return true;
  }
  if (first === 192 && second === 0 && third === 0 && fourth === 192) {
    return true;
  }
  return first === 168 && second === 63 && third === 129 && fourth === 16;
}

function isBlockedIpv4Octets(
  octets: readonly [number, number, number, number],
): boolean {
  const [first] = octets;
  if (first === 0 || first === 127 || first >= 224) return true;
  return isCloudMetadataIpv4(octets);
}

function parseIpv6Segment(segment: string): number[] | null {
  if (segment === "") return [];
  const parts = segment.split(":");
  const hextets: number[] = [];
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index];
    if (index === parts.length - 1 && part.includes(".")) {
      const ipv4 = parseIpv4Octets(part);
      if (ipv4 === null) return null;
      hextets.push((ipv4[0] << 8) | ipv4[1], (ipv4[2] << 8) | ipv4[3]);
      continue;
    }
    if (!/^[0-9a-f]{1,4}$/i.test(part)) return null;
    hextets.push(Number.parseInt(part, 16));
  }
  return hextets;
}

function parseIpv6Hextets(rawHost: string): readonly number[] | null {
  if (!rawHost.startsWith("[") || !rawHost.endsWith("]")) return null;
  const inner = rawHost.slice(1, -1);
  const zoneIndex = inner.indexOf("%");
  const address = zoneIndex >= 0 ? inner.slice(0, zoneIndex) : inner;
  const halves = address.split("::");
  if (halves.length > 2) return null;

  const left = parseIpv6Segment(halves[0]);
  if (left === null) return null;
  if (halves.length === 1) return left.length === 8 ? left : null;

  const right = parseIpv6Segment(halves[1]);
  if (right === null) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;
  return [...left, ...Array.from({ length: missing }, () => 0), ...right];
}

function hasZeroRange(
  hextets: readonly number[],
  start: number,
  end: number,
): boolean {
  for (let index = start; index < end; index += 1) {
    if (hextets[index] !== 0) return false;
  }
  return true;
}

function isLowEmbeddedIpv4Prefix(hextets: readonly number[]): boolean {
  const zeros0To4 = hasZeroRange(hextets, 0, 4);
  if (zeros0To4 && hextets[4] === 0 && (hextets[5] === 0xffff || hextets[5] === 0)) {
    return true;
  }
  if (zeros0To4 && hextets[4] === 0xffff && hextets[5] === 0) {
    return true;
  }
  if (hextets[0] === 0x0064 && hextets[1] === 0xff9b && hasZeroRange(hextets, 2, 6)) {
    return true;
  }
  return (
    hextets[0] === 0x0064 &&
    hextets[1] === 0xff9b &&
    hextets[2] === 0x0001 &&
    hasZeroRange(hextets, 3, 6)
  );
}

function extractEmbeddedIpv4(
  hextets: readonly number[],
): readonly [number, number, number, number] | null {
  if (hextets[0] === 0x2002) {
    return [hextets[1] >> 8, hextets[1] & 0xff, hextets[2] >> 8, hextets[2] & 0xff];
  }
  if (!isLowEmbeddedIpv4Prefix(hextets)) return null;
  const high = hextets[6];
  const low = hextets[7];
  return [high >> 8, high & 0xff, low >> 8, low & 0xff];
}

function isCloudMetadataIpv6(hextets: readonly number[]): boolean {
  if (!hasZeroRange(hextets, 2, 7) || hextets[7] !== 0x0254) return false;
  const isAwsImds = hextets[0] === 0xfd00 && hextets[1] === 0x0ec2;
  const isGcpImds = hextets[0] === 0xfd20 && hextets[1] === 0x00ce;
  return isAwsImds || isGcpImds;
}

function isBlockedIpv6Hextets(hextets: readonly number[]): boolean {
  if (hasZeroRange(hextets, 0, 8)) return true;
  if (hasZeroRange(hextets, 0, 7) && hextets[7] === 1) return true;
  const first = hextets[0];
  if ((first & 0xffc0) === 0xfe80 || (first & 0xffc0) === 0xfec0) return true;
  if ((first & 0xff00) === 0xff00) return true;
  if (isCloudMetadataIpv6(hextets)) return true;
  const embeddedIpv4 = extractEmbeddedIpv4(hextets);
  return embeddedIpv4 !== null && isBlockedIpv4Octets(embeddedIpv4);
}

function isBlockedHostname(normalizedHost: string): boolean {
  if (BLOCKED_HOSTS.has(normalizedHost)) return true;
  for (const host of BLOCKED_HOSTS) {
    if (normalizedHost.endsWith(`.${host}`)) return true;
  }
  return false;
}

function isValidDnsHostname(host: string): boolean {
  const labels = host.split(".");
  if (labels.length < 2) return false;
  for (const label of labels) {
    if (!DNS_LABEL_PATTERN.test(label)) return false;
  }
  return NON_DIGIT_DNS_CHAR_PATTERN.test(labels[labels.length - 1]);
}

function validateHostname(hostname: string): string | null {
  if (hostname.startsWith("[") && hostname.endsWith("]")) {
    const hextets = parseIpv6Hextets(hostname);
    if (hextets === null) return "HTTP action URL has an invalid IPv6 host";
    if (isBlockedIpv6Hextets(hextets)) {
      return HOST_NOT_ALLOWED;
    }
    return null;
  }

  const normalized = stripSingleTrailingDot(hostname.toLowerCase());
  if (normalized.length === 0) return "HTTP action URL must include a host";

  const ipv4 = parseIpv4Octets(normalized);
  if (ipv4 !== null) {
    if (isBlockedIpv4Octets(ipv4)) {
      return HOST_NOT_ALLOWED;
    }
    return null;
  }

  if (isBlockedHostname(normalized)) {
    return HOST_NOT_ALLOWED;
  }

  if (!isValidDnsHostname(normalized)) {
    return "HTTP action URL must use a fully qualified host";
  }

  return null;
}

function authorityHost(authority: string): string {
  if (authority.startsWith("[")) {
    return authority.slice(0, authority.indexOf("]") + 1);
  }
  const colonIndex = authority.lastIndexOf(":");
  if (colonIndex < 0) return authority;
  return authority.slice(0, colonIndex);
}

function validateTemplatedHost(host: string): string | null {
  const staticHost = host
    .replace(TEMPLATE_TOKEN_PATTERN, "")
    .split(".")
    .filter((label) => label.length > 0)
    .join(".");
  if (validateHostname(staticHost) === HOST_NOT_ALLOWED) return HOST_NOT_ALLOWED;
  return null;
}

interface ResolvedRedirectStep {
  url: URL;
  method: string;
  headers: HeadersInit | undefined;
  body: string | undefined;
}

/**
 * Lexically validates an HTTP runbook action URL against non-HTTP schemes,
 * embedded credentials, loopback, link-local, cloud metadata, multicast, and
 * single-label hostnames.
 *
 * Defaults to strict mode. With `allowTemplates`, a URL that starts with a
 * template is accepted, and one with a template in its host is only rejected
 * when the host's fixed text already names a blocked target, so callers must
 * validate again in strict mode after resolving it. Private network addresses
 * and multi-label internal names stay allowed for on-call runbooks. DNS
 * resolution is not performed.
 */
export function validateRunbookHttpUrl(
  rawUrl: string,
  options: RunbookHttpUrlValidationOptions = {},
): string | null {
  const allowTemplates = options.allowTemplates ?? false;
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0 || hasControlCharacter(trimmed)) {
    return "HTTP action URL is invalid";
  }

  if (allowTemplates && (trimmed.startsWith("{{") || trimmed.startsWith("${"))) {
    return null;
  }

  const split = splitUrlAuthority(trimmed);
  if (split === null || !ALLOWED_PROTOCOLS.has(`${split.scheme.toLowerCase()}:`)) {
    return "HTTP action URL must use http: or https:";
  }

  if (split.authority.includes("@")) {
    return "HTTP action URL must not include embedded credentials";
  }

  let target = trimmed;
  if (allowTemplates) {
    const host = authorityHost(split.authority);
    if (host.replace(TEMPLATE_TOKEN_PATTERN, "") !== host) {
      return validateTemplatedHost(host);
    }
    target = `${split.scheme}://${split.authority.replace(TEMPLATE_TOKEN_PATTERN, "")}`;
  }

  let parsed: URL;
  try {
    parsed = new URL(target);
  } catch {
    return "HTTP action URL is invalid";
  }

  if (parsed.username !== "" || parsed.password !== "") {
    return "HTTP action URL must not include embedded credentials";
  }

  return validateHostname(parsed.hostname);
}

function createRunbookHttpUrlSchema(options: {
  allowTemplates: boolean;
  allowEmpty: boolean;
}) {
  return z.string().superRefine((value, ctx) => {
    if (options.allowEmpty && value.trim().length === 0) return;
    const error = validateRunbookHttpUrl(value, {
      allowTemplates: options.allowTemplates,
    });
    if (error !== null) {
      ctx.addIssue({
        code: "custom",
        message: error,
      });
    }
  });
}

/** Schema validating an HTTP runbook action URL template (allows empty drafts). */
export const runbookActionUrlSchema = createRunbookHttpUrlSchema({
  allowTemplates: true,
  allowEmpty: true,
});

/** Schema validating a concrete HTTP URL with SSRF and internal-host protections. */
export const runbookHttpUrlSchema = createRunbookHttpUrlSchema({
  allowTemplates: false,
  allowEmpty: false,
});

function isSensitiveRedirectHeader(name: string): boolean {
  const lower = name.toLowerCase();
  return SENSITIVE_HEADER_NAME_PARTS.some((part) => lower.includes(part));
}

function filterHeadersForRedirect(
  headers: HeadersInit | undefined,
  sameOrigin: boolean,
  dropBodyHeaders: boolean,
): Headers | undefined {
  if (headers === undefined) return undefined;
  const next = new Headers();
  for (const [key, value] of new Headers(headers).entries()) {
    const lower = key.toLowerCase();
    if (dropBodyHeaders && (lower === "content-type" || lower === "content-length")) {
      continue;
    }
    if (!sameOrigin && isSensitiveRedirectHeader(key)) {
      continue;
    }
    next.append(key, value);
  }
  return next;
}

async function cancelRedirectBody(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => undefined);
}

function resolveValidatedRedirect(
  currentUrl: URL,
  status: number,
  location: string,
  method: string,
  headers: HeadersInit | undefined,
  body: string | undefined,
): ResolvedRedirectStep {
  let nextUrl: URL;
  try {
    nextUrl = new URL(location, currentUrl);
  } catch {
    throw new Error("HTTP redirect target URL is invalid");
  }

  const redirectError = validateRunbookHttpUrl(nextUrl.toString());
  if (redirectError !== null) {
    throw new Error(`HTTP redirect blocked: ${redirectError}`);
  }

  const shouldSwitchToGet =
    status === 303 || ((status === 301 || status === 302) && method === "POST");
  let nextMethod = method;
  let nextBody = body;
  if (shouldSwitchToGet) {
    nextMethod = "GET";
    nextBody = undefined;
  }
  const nextHeaders = filterHeadersForRedirect(
    headers,
    nextUrl.origin === currentUrl.origin,
    shouldSwitchToGet,
  );
  return {
    url: nextUrl,
    method: nextMethod,
    headers: nextHeaders,
    body: nextBody,
  };
}

/**
 * Sends an HTTP request after validating the initial URL and every redirect
 * target with strict SSRF checks, stripping sensitive headers across origins.
 */
export async function fetchValidatedRunbookHttp(
  initialUrl: string,
  init: ValidatedRunbookHttpInit,
): Promise<Response> {
  const initialError = validateRunbookHttpUrl(initialUrl);
  if (initialError !== null) {
    throw new Error(initialError);
  }

  let step: ResolvedRedirectStep = {
    url: new URL(initialUrl),
    method: init.method,
    headers: init.headers,
    body: init.body,
  };

  for (let hop = 0; hop <= MAX_HTTP_REDIRECTS; hop += 1) {
    const response = await fetch(step.url.toString(), {
      method: step.method,
      headers: step.headers,
      body: step.body,
      redirect: "manual",
      signal: init.signal,
    });

    if (!REDIRECT_STATUS_CODES.has(response.status)) {
      return response;
    }

    const location = response.headers.get("location");
    if (location === null || location.trim().length === 0) {
      return response;
    }

    await cancelRedirectBody(response);
    if (hop === MAX_HTTP_REDIRECTS) {
      throw new Error("HTTP request exceeded maximum redirect limit");
    }

    step = resolveValidatedRedirect(
      step.url,
      response.status,
      location,
      step.method,
      step.headers,
      step.body,
    );
  }

  throw new Error("HTTP request exceeded maximum redirect limit");
}
