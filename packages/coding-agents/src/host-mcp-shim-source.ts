// Source of the stdio-to-HTTP MCP shim spawned by CLI providers (Codex,
// Antigravity, OpenCode). Kept as an embedded string because the desktop app's
// main bundle cannot ship adjacent script files: electron-vite folds this
// package into out/main and a packaged app serves code from an asar archive,
// which external CLI processes cannot spawn from. The endpoint writes this
// source to a real file on disk at session start and hands CLIs that path.
import { RUNBOOK_COMPLETION_WAIT_TIMEOUT_MS } from '@bitsentry-ce/core/features/agent-runtime'

const DEFAULT_TOOL_CALL_TIMEOUT_MS = Math.max(65_000, RUNBOOK_COMPLETION_WAIT_TIMEOUT_MS + 5_000)

export const HOST_MCP_SHIM_FILE_NAME = 'bitsentry-host-mcp-shim.cjs'

export const HOST_MCP_SHIM_SOURCE = `#!/usr/bin/env node

const url = process.env.BITSENTRY_MCP_URL
const token = process.env.BITSENTRY_MCP_TOKEN
const contextId = process.env.BITSENTRY_MCP_CONTEXT_ID
const protocolVersion = '2026-07-28'
const legacyProtocolVersion = '2025-11-25'
const BASE64_SENTINEL_PREFIX = '=?base64?'
const BASE64_SENTINEL_SUFFIX = '?='

function timeoutFromEnv(name, fallback) {
  const value = Number(process.env[name])
  return Number.isFinite(value) && value > 0 ? value : fallback
}

const shortRequestTimeoutMs = timeoutFromEnv('BITSENTRY_MCP_SHORT_TIMEOUT_MS', 10_000)
const toolCallTimeoutMs = timeoutFromEnv('BITSENTRY_MCP_TOOL_TIMEOUT_MS', ${String(DEFAULT_TOOL_CALL_TIMEOUT_MS)})
const clientInfo = { name: 'bitsentry-host-mcp-legacy-shim', version: '1.0.0' }
const clientCapabilities = {}

const inFlightRequests = new Map()
const requestCancelled = Symbol('request cancelled')

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function hasNonAsciiOrControl(value) {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code < 0x20 || code > 0x7e) return true
  }
  return false
}

function routingHeaderValue(value) {
  if (
    value.startsWith(BASE64_SENTINEL_PREFIX) ||
    value !== value.trim() ||
    hasNonAsciiOrControl(value)
  ) {
    return \`\${BASE64_SENTINEL_PREFIX}\${Buffer.from(value, 'utf8').toString('base64')}\${BASE64_SENTINEL_SUFFIX}\`
  }
  return value
}

async function* readLines(stream) {
  const decoder = new TextDecoder('utf-8')
  let buffered = ''
  for await (const chunk of stream) {
    buffered += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true })
    let start = 0
    let newlineIndex = buffered.indexOf('\\n', start)
    while (newlineIndex !== -1) {
      const end = newlineIndex > start && buffered.charCodeAt(newlineIndex - 1) === 13 ? newlineIndex - 1 : newlineIndex
      yield buffered.slice(start, end)
      start = newlineIndex + 1
      newlineIndex = buffered.indexOf('\\n', start)
    }
    if (start > 0) buffered = buffered.slice(start)
  }
  buffered += decoder.decode()
  if (buffered.length > 0) {
    yield buffered.endsWith('\\r') ? buffered.slice(0, -1) : buffered
  }
}

async function* readSseMessages(stream) {
  let isMessage = true
  let data = []
  const finish = () => {
    const text = isMessage ? data.join('\\n').trim() : ''
    isMessage = true
    data = []
    return text === '' ? [] : [JSON.parse(text)]
  }
  for await (const line of readLines(stream)) {
    if (line === '') yield* finish()
    const [, field, value] = /^(event|data)(?:: ?(.*))?$/.exec(line) ?? []
    if (field === 'event') isMessage = value === 'message'
    else if (field === 'data') data.push(value ?? '')
  }
  yield* finish()
}

async function* readReplies(response) {
  if (response.status === 202 || response.status === 204) {
    await response.body?.cancel().catch(() => {})
  } else if (response.headers.get('content-type')?.includes('text/event-stream')) {
    if (response.body !== null) yield* readSseMessages(response.body)
  } else {
    const body = await response.text()
    if (body.length > 0) yield JSON.parse(body)
  }
}

function modernEnvelope(legacyMeta) {
  const traceMeta = isRecord(legacyMeta)
    ? Object.fromEntries(Object.entries(legacyMeta).filter(([key]) => key === 'traceparent' || key === 'tracestate' || key === 'baggage' || key === 'progressToken'))
    : {}
  return {
    ...traceMeta,
    'io.modelcontextprotocol/protocolVersion': protocolVersion,
    'io.modelcontextprotocol/clientInfo': clientInfo,
    'io.modelcontextprotocol/clientCapabilities': clientCapabilities,
  }
}

function modernRequest(message) {
  const legacyParams = isRecord(message.params) ? message.params : {}
  const params = {
    ...legacyParams,
    _meta: modernEnvelope(legacyParams._meta),
  }
  if (message.method === 'tools/call') {
    const argumentsValue = isRecord(params.arguments) ? params.arguments : {}
    params.arguments = {
      ...argumentsValue,
      ...(argumentsValue.contextId === undefined ? { contextId } : {}),
    }
  }
  const headers = {
    authorization: \`Bearer \${token}\`,
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    'mcp-protocol-version': protocolVersion,
    'mcp-method': message.method,
  }
  if (typeof params.name === 'string') headers['mcp-name'] = routingHeaderValue(params.name)
  return {
    headers,
    body: JSON.stringify({ ...message, params }),
  }
}

function requestLabel(message) {
  if (message.method !== 'tools/call') return String(message.method)
  return typeof message.params?.name === 'string' ? \`tools/call \${message.params.name}\` : 'tools/call'
}

async function* exchange(message) {
  const isListen = message.method === 'subscriptions/listen'
  const timeoutMs = message.method === 'tools/call' ? toolCallTimeoutMs : shortRequestTimeoutMs
  const abortController = new AbortController()
  const { signal } = abortController
  const entry = { isListen, cancel: () => abortController.abort(requestCancelled) }
  if (message.id !== undefined) inFlightRequests.set(message.id, entry)
  const timeout = setTimeout(() => abortController.abort(), timeoutMs)
  let answered = false
  try {
    const response = await fetch(url, { method: 'POST', ...modernRequest(message), signal })
    if (isListen) clearTimeout(timeout)
    if (!response.ok) {
      throw new Error(\`Host MCP request failed with status \${response.status}: \${await response.text() || response.statusText}\`)
    }
    for await (const reply of readReplies(response)) {
      if (signal.aborted) break
      if (reply?.id === message.id) answered = true
      yield reply
    }
    signal.throwIfAborted()
    if (isListen && !answered) throw new Error('Host MCP subscriptions/listen stream ended without a result')
  } catch (error) {
    if (signal.reason === requestCancelled) return
    if (signal.aborted && !answered) {
      throw new Error(\`Host MCP \${requestLabel(message)} exceeded its \${timeoutMs}ms budget and was aborted\`)
    }
    if (!signal.aborted) throw error
  } finally {
    clearTimeout(timeout)
    if (inFlightRequests.get(message.id) === entry) inFlightRequests.delete(message.id)
  }
}

let discovery

async function requestDiscovery() {
  for await (const reply of exchange({ jsonrpc: '2.0', id: 'bitsentry-discover', method: 'server/discover' })) {
    if (reply?.error === undefined && reply?.result !== undefined) return reply.result
    throw new Error(reply?.error?.message ?? 'Stateless MCP discovery failed')
  }
  throw new Error('Stateless MCP discovery failed')
}

function discover() {
  discovery ??= requestDiscovery().catch((error) => {
    discovery = undefined
    throw error
  })
  return discovery
}

async function* handleLegacyRequest(message) {
  if (message.method === 'notifications/initialized') return
  if (message.method === 'initialize') {
    const result = await discover()
    yield {
      jsonrpc: '2.0',
      id: message.id ?? null,
      result: {
        protocolVersion: legacyProtocolVersion,
        capabilities: result.capabilities,
        serverInfo: { name: 'bitsentry-host-tools', version: '1.0.0' },
        ...(typeof result.instructions === 'string' ? { instructions: result.instructions } : {}),
      },
    }
    return
  }
  yield* exchange(message)
}

if (!url || !token || !contextId) {
  process.stderr.write('BITSENTRY_MCP_URL, BITSENTRY_MCP_TOKEN, and BITSENTRY_MCP_CONTEXT_ID are required.\\n')
  process.exitCode = 1
} else {
  ;(async () => {
    let stdout = Promise.resolve()
    const pending = new Set()
    const writeMessage = async (message) => {
      stdout = stdout.then(() => new Promise((resolve, reject) => {
        process.stdout.write(\`\${JSON.stringify(message)}\\n\`, (error) => error ? reject(error) : resolve())
      })).catch((error) => {
        process.stderr.write(\`[bitsentry-host-mcp] stdout write failed: \${error instanceof Error ? error.message : String(error)}\\n\`)
      })
      await stdout
    }
    const handleLine = async (line) => {
      let request
      try {
        request = JSON.parse(line)
        if (request.method === 'notifications/cancelled') {
          inFlightRequests.get(request.params?.requestId)?.cancel()
          return
        }
        for await (const message of handleLegacyRequest(request)) await writeMessage(message)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (!isRecord(request) || request.id === undefined) {
          process.stderr.write(\`[bitsentry-host-mcp] notification failed: \${message}\\n\`)
          return
        }
        const id = request.id
        await writeMessage({ jsonrpc: '2.0', error: { code: -32000, message }, id })
      }
    }
    for await (const line of readLines(process.stdin)) {
      if (line.trim().length === 0) continue
      const task = handleLine(line).finally(() => pending.delete(task))
      pending.add(task)
    }
    for (const request of inFlightRequests.values()) {
      if (request.isListen) request.cancel()
    }
    await Promise.allSettled(pending)
  })()
}
`
