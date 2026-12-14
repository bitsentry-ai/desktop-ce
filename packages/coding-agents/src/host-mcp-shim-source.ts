// Source of the stdio-to-HTTP MCP shim spawned by CLI providers (Codex,
// Antigravity, OpenCode). Kept as an embedded string because the desktop app's
// main bundle cannot ship adjacent script files: electron-vite folds this
// package into out/main and a packaged app serves code from an asar archive,
// which external CLI processes cannot spawn from. The endpoint writes this
// source to a real file on disk at session start and hands CLIs that path.
import { RUNBOOK_COMPLETION_WAIT_TIMEOUT_MS } from '@bitsentry-ce/core/features/agent-runtime'

export const HOST_MCP_SHIM_FILE_NAME = 'bitsentry-host-mcp-shim.cjs'

export const HOST_MCP_SHIM_SOURCE = `#!/usr/bin/env node

const readline = require('node:readline')

const url = process.env.BITSENTRY_MCP_URL
const token = process.env.BITSENTRY_MCP_TOKEN
const contextId = process.env.BITSENTRY_MCP_CONTEXT_ID
const protocolVersion = '2026-07-28'
const legacyProtocolVersion = '2025-11-25'
function timeoutFromEnv(name, fallback) {
  const value = Number(process.env[name])
  return Number.isFinite(value) && value > 0 ? value : fallback
}
const shortRequestTimeoutMs = timeoutFromEnv('BITSENTRY_MCP_SHORT_TIMEOUT_MS', 10_000)
const toolCallTimeoutMs = timeoutFromEnv('BITSENTRY_MCP_TOOL_TIMEOUT_MS', ${RUNBOOK_COMPLETION_WAIT_TIMEOUT_MS + 5_000})
const clientInfo = { name: 'bitsentry-host-mcp-legacy-shim', version: '1.0.0' }
const clientCapabilities = {}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function parseResponse(response, body) {
  const messages = response.headers.get('content-type')?.includes('text/event-stream')
    ? body.split('\\n').filter((entry) => entry.startsWith('data:')).map((entry) => entry.slice('data:'.length).trim())
    : [body]
  return messages.filter((message) => message.length > 0).map((message) => JSON.parse(message))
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
  if (typeof params.name === 'string') headers['mcp-name'] = params.name
  return {
    headers,
    body: JSON.stringify({ ...message, params }),
  }
}

function requestTimeoutFor(message) {
  return message.method === 'tools/call' ? toolCallTimeoutMs : shortRequestTimeoutMs
}

function requestLabel(message) {
  if (message.method !== 'tools/call') return String(message.method)
  return typeof message.params?.name === 'string' ? \`tools/call \${message.params.name}\` : 'tools/call'
}

function failedResponseError(response, body) {
  return new Error(\`Host MCP request failed with status \${response.status}: \${body || response.statusText}\`)
}

async function sendModernRequest(message) {
  const translated = modernRequest(message)
  const abortController = new AbortController()
  const timeoutMs = requestTimeoutFor(message)
  const timeout = setTimeout(() => abortController.abort(), timeoutMs)
  try {
    const response = await fetch(url, { method: 'POST', ...translated, signal: abortController.signal })
    const body = await response.text()
    if (!response.ok) throw failedResponseError(response, body)
    return parseResponse(response, body)
  } catch (error) {
    if (abortController.signal.aborted) {
      throw new Error(\`Host MCP \${requestLabel(message)} exceeded its \${timeoutMs}ms budget and was aborted\`)
    }
    throw error
  } finally {
    clearTimeout(timeout)
  }
}

const openListens = new Map()
const listenCancelled = Symbol('listen cancelled')

async function forwardEventStream(response, writeMessage) {
  const decoder = new TextDecoder()
  let buffered = ''
  const forwardLines = async () => {
    let newline = buffered.indexOf('\\n')
    while (newline !== -1) {
      const line = buffered.slice(0, newline).trim()
      buffered = buffered.slice(newline + 1)
      const data = line.startsWith('data:') ? line.slice('data:'.length).trim() : ''
      if (data.length > 0) await writeMessage(JSON.parse(data))
      newline = buffered.indexOf('\\n')
    }
  }
  for await (const chunk of response.body) {
    buffered += decoder.decode(chunk, { stream: true })
    await forwardLines()
  }
  buffered += \`\${decoder.decode()}\\n\`
  await forwardLines()
}

async function forwardListen(message, writeMessage) {
  const abortController = new AbortController()
  openListens.set(message.id, abortController)
  const timeout = setTimeout(() => abortController.abort(), shortRequestTimeoutMs)
  let answered = false
  const relay = async (reply) => {
    if (reply?.id === message.id) answered = true
    await writeMessage(reply)
  }
  try {
    const response = await fetch(url, { method: 'POST', ...modernRequest(message), signal: abortController.signal })
    clearTimeout(timeout)
    if (!response.ok) throw failedResponseError(response, await response.text())
    if (response.headers.get('content-type')?.includes('text/event-stream')) {
      await forwardEventStream(response, relay)
    } else {
      for (const reply of parseResponse(response, await response.text())) await relay(reply)
    }
    if (!answered) throw new Error('Host MCP subscriptions/listen stream ended without a result')
  } catch (error) {
    if (abortController.signal.reason === listenCancelled) return
    if (abortController.signal.aborted) {
      throw new Error(\`Host MCP subscriptions/listen exceeded its \${shortRequestTimeoutMs}ms budget and was aborted\`)
    }
    throw error
  } finally {
    clearTimeout(timeout)
    openListens.delete(message.id)
  }
}

function cancelListen(requestId) {
  const abortController = openListens.get(requestId)
  if (abortController === undefined) return false
  abortController.abort(listenCancelled)
  return true
}

let discovery

async function discover() {
  if (discovery === undefined) {
    const candidate = (async () => {
      const [response] = await sendModernRequest({ jsonrpc: '2.0', id: 'bitsentry-discover', method: 'server/discover' })
      if (response?.error !== undefined || response?.result === undefined) {
        throw new Error(response?.error?.message ?? 'Stateless MCP discovery failed')
      }
      return response.result
    })()
    discovery = candidate
    try {
      return await candidate
    } catch (error) {
      if (discovery === candidate) discovery = undefined
      throw error
    }
  }
  return await discovery
}

async function handleLegacyRequest(message) {
  if (message.method === 'notifications/initialized') return []
  if (message.method === 'initialize') {
    const result = await discover()
    return [{
      jsonrpc: '2.0',
      id: message.id ?? null,
      result: {
        protocolVersion: legacyProtocolVersion,
        capabilities: result.capabilities,
        serverInfo: { name: 'bitsentry-host-tools', version: '1.0.0' },
        ...(typeof result.instructions === 'string' ? { instructions: result.instructions } : {}),
      },
    }]
  }
  return await sendModernRequest(message)
}

if (!url || !token || !contextId) {
  process.stderr.write('BITSENTRY_MCP_URL, BITSENTRY_MCP_TOKEN, and BITSENTRY_MCP_CONTEXT_ID are required.\\n')
  process.exitCode = 1
} else {
  const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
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
        if (request.method === 'subscriptions/listen') {
          await forwardListen(request, writeMessage)
          return
        }
        if (request.method === 'notifications/cancelled' && cancelListen(request.params?.requestId)) return
        const messages = await handleLegacyRequest(request)
        for (const message of messages) await writeMessage(message)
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
    for await (const line of input) {
      if (line.trim().length === 0) continue
      const task = handleLine(line).finally(() => pending.delete(task))
      pending.add(task)
    }
    for (const requestId of [...openListens.keys()]) cancelListen(requestId)
    await Promise.allSettled(pending)
  })()
}
`
