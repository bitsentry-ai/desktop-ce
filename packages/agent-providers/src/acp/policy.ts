import { realpathSync } from 'node:fs'
import path from 'node:path'
import { asRecord, asString, type AccessLevel, type JsonObject } from '../types.js'
import type { AcpToolCallRegistry } from './normalizer.js'
import type {
  AcpPermissionOption,
  AcpPermissionOptionKind,
  AcpPermissionResponse,
  AcpToolCallIdentity,
  AcpToolCallLocation,
  AcpToolKind,
} from './types.js'

const AUTO_ACCEPT_ALLOWED_KINDS = new Set<AcpToolKind>([
  'read',
  'search',
  'think',
  'edit',
  'delete',
  'move',
])

const KNOWN_TOOL_KINDS = new Set<AcpToolKind>([
  'read',
  'edit',
  'delete',
  'move',
  'search',
  'execute',
  'think',
  'fetch',
  'switch_mode',
  'other',
])

export interface AcpPermissionRequestInfo {
  sessionId?: string
  toolCallId?: string
  name?: string
  title?: string
  kind?: AcpToolKind
  hasRawInput: boolean
  /** The tool call's `rawInput` when it is a JSON object, as the agent sent it. */
  rawInput?: JsonObject
  locations: AcpToolCallLocation[]
  command?: string
  options: AcpPermissionOption[]
  remembered?: AcpToolCallIdentity
}

export interface AcpPermissionPolicyOptions {
  accessLevel: AccessLevel
  /** Optional custom predicate for explicitly allowed tool calls (e.g. host MCP tools). */
  isAllowedToolCall?: (request: AcpPermissionRequestInfo) => boolean
  /** Optional workspace roots; when set, `edit`/`delete`/`move` outside roots is rejected in `auto-accept-edits`. */
  workspaceRoots?: readonly string[]
  /** Optional interactive/custom resolver; returning undefined falls back to the automatic policy. */
  customDecider?: (
    request: AcpPermissionRequestInfo,
  ) => Promise<AcpPermissionResponse | undefined> | AcpPermissionResponse | undefined
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function hasOwn(record: JsonObject, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key)
}

function normalizeKnownKind(value: unknown): AcpToolKind | undefined {
  if (typeof value !== 'string') return undefined
  return KNOWN_TOOL_KINDS.has(value as AcpToolKind) ? (value as AcpToolKind) : undefined
}

function resolvePathFollowingSymlinks(targetPath: string): string {
  const resolved = path.resolve(targetPath)
  try {
    return realpathSync(resolved)
  } catch {
    // Target may not exist yet (e.g. creating a new file); resolve its nearest existing ancestor.
    const trailingSegments: string[] = []
    let current = resolved
    for (;;) {
      const parent = path.dirname(current)
      if (parent === current) return resolved
      trailingSegments.unshift(path.basename(current))
      current = parent
      try {
        return path.join(realpathSync(current), ...trailingSegments)
      } catch {
        // Keep walking up.
      }
    }
  }
}

export function isPathWithinRoots(targetPath: string, roots: readonly string[]): boolean {
  if (roots.length === 0) return true
  const resolvedTarget = resolvePathFollowingSymlinks(targetPath)
  return roots.some((root) => {
    const resolvedRoot = resolvePathFollowingSymlinks(root)
    const relative = path.relative(resolvedRoot, resolvedTarget)
    return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
  })
}

function parsePermissionOptions(rawOptions: unknown): AcpPermissionOption[] {
  const options: AcpPermissionOption[] = []
  for (const raw of asArray(rawOptions)) {
    const record = asRecord(raw)
    const kind = asString(record?.kind)
    const optionId = asString(record?.optionId)
    if (kind === undefined || optionId === undefined) continue
    if (
      kind === 'allow_once' ||
      kind === 'allow_always' ||
      kind === 'reject_once' ||
      kind === 'reject_always'
    ) {
      options.push({ kind, optionId, name: asString(record?.name) })
    }
  }
  return options
}

function extractRequestLocations(record: JsonObject | undefined): AcpToolCallLocation[] {
  const result: AcpToolCallLocation[] = []
  for (const entry of asArray(record?.locations)) {
    const loc = asRecord(entry)
    const filePath = asString(loc?.path)
    if (filePath === undefined) continue
    const line = typeof loc?.line === 'number' && Number.isFinite(loc.line) ? loc.line : undefined
    result.push(line === undefined ? { path: filePath } : { path: filePath, line })
  }
  return result
}

/**
 * Extracts normalized permission request fields from both ACP v1 (`toolCall`)
 * and ACP v2 (`subject: { type: 'tool_call' | 'command', ... }`) payloads.
 */
export function parseAcpPermissionRequest(
  params: unknown,
  registry?: AcpToolCallRegistry,
): AcpPermissionRequestInfo {
  const envelope = asRecord(params)
  const sessionId = asString(envelope?.sessionId)
  const options = parsePermissionOptions(envelope?.options)

  // ACP v2 uses `subject` (`tool_call` or `command`), while v1 uses `toolCall`.
  const subject = asRecord(envelope?.subject)
  const v1ToolCall = asRecord(envelope?.toolCall)
  const active = subject ?? v1ToolCall

  const isV2Command = subject !== undefined && subject.type === 'command'
  const command = isV2Command ? asString(subject.command) : undefined
  const toolCallId = asString(active?.toolCallId)
  const remembered = registry?.get(sessionId, toolCallId)

  const name = asString(active?.name) ?? asString(active?.toolName) ?? remembered?.name
  const title = asString(active?.title) ?? command ?? remembered?.title
  const explicitKind = normalizeKnownKind(active?.kind) ?? normalizeKnownKind(remembered?.kind)
  // Security: v2 `subject.type === 'command'` must ALWAYS be classified as `execute`
  // regardless of any self-declared `kind` in the untrusted agent payload.
  const kind = isV2Command ? 'execute' : explicitKind
  const hasRawInput = (active !== undefined && hasOwn(active, 'rawInput')) || remembered?.hasRawInput === true
  const rawInput = asRecord(active?.rawInput)
  const locations = extractRequestLocations(active)
  const mergedLocations = locations.length > 0 ? locations : (remembered?.locations ?? [])

  return {
    sessionId,
    toolCallId,
    name,
    title,
    kind,
    hasRawInput,
    ...(rawInput === undefined ? {} : { rawInput }),
    locations: mergedLocations,
    command,
    options,
    remembered,
  }
}

export function selectPermissionOption(
  options: readonly AcpPermissionOption[],
  preferredKinds: readonly AcpPermissionOptionKind[],
): AcpPermissionResponse {
  for (const kind of preferredKinds) {
    const match = options.find((opt) => opt.kind === kind)
    if (match !== undefined) {
      return { outcome: { outcome: 'selected', optionId: match.optionId } }
    }
  }
  return { outcome: { outcome: 'cancelled' } }
}

function areMutationLocationsWithinRoots(
  request: AcpPermissionRequestInfo,
  roots: readonly string[] | undefined,
): boolean {
  if (roots === undefined || roots.length === 0 || request.locations.length === 0) return true
  const kind = request.kind
  if (kind !== 'edit' && kind !== 'delete' && kind !== 'move') return true
  return request.locations.every((loc) => isPathWithinRoots(loc.path, roots))
}

export function canAllowAcpTool(
  request: AcpPermissionRequestInfo,
  policy: AcpPermissionPolicyOptions,
): boolean {
  if (policy.accessLevel === 'full-access') return true
  if (policy.isAllowedToolCall?.(request) === true) return true
  if (policy.accessLevel === 'runbook-only') return false
  if (request.kind === undefined) return false
  if (!AUTO_ACCEPT_ALLOWED_KINDS.has(request.kind)) return false
  return areMutationLocationsWithinRoots(request, policy.workspaceRoots)
}

const ALLOW_PREFERENCE: readonly AcpPermissionOptionKind[] = ['allow_once', 'allow_always']
const REJECT_PREFERENCE: readonly AcpPermissionOptionKind[] = ['reject_once', 'reject_always']

function permissionPreference(allowed: boolean): readonly AcpPermissionOptionKind[] {
  return allowed ? ALLOW_PREFERENCE : REJECT_PREFERENCE
}

export async function decideAcpPermission(
  params: unknown,
  policy: AcpPermissionPolicyOptions,
  registry?: AcpToolCallRegistry,
): Promise<{ decision: 'allow' | 'reject'; response: AcpPermissionResponse; request: AcpPermissionRequestInfo }> {
  const request = parseAcpPermissionRequest(params, registry)
  if (policy.customDecider !== undefined) {
    const custom = await policy.customDecider(request)
    if (custom !== undefined) {
      const selectedId = custom.outcome.outcome === 'selected' ? custom.outcome.optionId : undefined
      const selectedOpt = request.options.find((o) => o.optionId === selectedId)
      const allowed = selectedOpt?.kind === 'allow_once' || selectedOpt?.kind === 'allow_always'
      return { decision: allowed ? 'allow' : 'reject', response: custom, request }
    }
  }

  const allowed = canAllowAcpTool(request, policy)
  const response = selectPermissionOption(request.options, permissionPreference(allowed))

  return { decision: allowed ? 'allow' : 'reject', response, request }
}
