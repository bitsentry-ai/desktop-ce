import http from 'http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  __setLoadClaudeSdkQueryForTests,
  createClaudeCodeSubscriptionEnv,
  executeClaudeCode,
  type ClaudeCodeQueryOptions,
} from '@bitsentry-ce/coding-agents'
import { setAgentProcessRuntimeForTesting } from '@bitsentry-ce/agent-providers/process'
import { OpenCode2HttpClient } from '@bitsentry-ce/agent-providers/opencode'
import { probeOpenCode, resetOpenCodeMajorVersionCacheForTesting } from '@bitsentry-ce/agent-providers/probe'
import type { JsonObject } from '@bitsentry-ce/core/shared/json'

const DESKTOP_CLAUDE_CLIENT_APP = 'bitsentry-desktop/0.1.0'

afterEach(() => {
  __setLoadClaudeSdkQueryForTests(undefined)
  setAgentProcessRuntimeForTesting({})
  resetOpenCodeMajorVersionCacheForTesting()
})

describe('Claude Code client identification', () => {
  it('names BitSentry Desktop as the SDK client app in the subscription env', () => {
    const env = createClaudeCodeSubscriptionEnv({
      PATH: '/usr/bin',
      HOME: '/home/oncall',
      ANTHROPIC_API_KEY: 'sk-ant-must-not-leak',
    })

    expect(env.CLAUDE_AGENT_SDK_CLIENT_APP).toBe(DESKTOP_CLAUDE_CLIENT_APP)
    expect(env.ANTHROPIC_API_KEY).toBeUndefined()
  })

  it('passes the client app to every Claude Code turn', async () => {
    const seenOptions: Array<ClaudeCodeQueryOptions | undefined> = []
    __setLoadClaudeSdkQueryForTests(() => ({ options }) => {
      seenOptions.push(options)
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: 'result', subtype: 'success', result: 'Disk is 91% full on /var.' }
        },
        getContextUsage: () => Promise.resolve({ totalTokens: 0, maxTokens: 0 }),
        close: () => undefined,
      }
    })

    const result = await executeClaudeCode({
      prompt: 'Why is the disk alert firing?',
      binaryPath: 'claude',
      abortController: new AbortController(),
    })

    expect(result.output).toBe('Disk is 91% full on /var.')
    expect(seenOptions).toHaveLength(1)
    expect(seenOptions[0]?.env.CLAUDE_AGENT_SDK_CLIENT_APP).toBe(DESKTOP_CLAUDE_CLIENT_APP)
  })
})

type ExecFileCallback = (error: Error | null, stdout: string, stderr: string) => void

function mockOpenCodeBinary(version: string): string[][] {
  const calls: string[][] = []
  const execFile = vi.fn((
    command: string,
    args: string[],
    _options: { timeout: number; env: NodeJS.ProcessEnv },
    callback: ExecFileCallback,
  ) => {
    calls.push([command, ...args])
    let stdout = ''
    if (args[0] === 'opencode') stdout = '/usr/local/bin/opencode\n'
    if (args.includes('--version')) stdout = `${version}\n`
    if (args.includes('models')) stdout = 'opencode/big-pickle\n'
    queueMicrotask(() => {
      callback(null, stdout, '')
    })
    return { exitCode: 0, killed: false, kill: vi.fn(), pid: 4242 }
  })
  setAgentProcessRuntimeForTesting({
    execFile: execFile as never,
    access: vi.fn(() => Promise.resolve()) as never,
    readdir: vi.fn(() => Promise.resolve([])) as never,
  })
  return calls
}

function openCodeSubcommandCalls(calls: string[][]): string[][] {
  return calls.filter(
    (call) => call[0] === '/usr/local/bin/opencode' && (call.includes('auth') || call.includes('models')),
  )
}

describe('OpenCode passive probe', () => {
  it('runs OpenCode 2 probe commands on a private server so no background service is left running', async () => {
    const calls = mockOpenCodeBinary('2.5.1')

    await probeOpenCode('/usr/local/bin/opencode')

    const probeCalls = openCodeSubcommandCalls(calls)
    expect(probeCalls.length).toBeGreaterThan(0)
    for (const call of probeCalls) {
      expect(call).toContain('--standalone')
    }
  })

  it('keeps OpenCode 1 probe commands unchanged', async () => {
    const calls = mockOpenCodeBinary('1.3.0')

    await probeOpenCode('/usr/local/bin/opencode')

    const probeCalls = openCodeSubcommandCalls(calls)
    expect(probeCalls.length).toBeGreaterThan(0)
    for (const call of probeCalls) {
      expect(call).not.toContain('--standalone')
    }
  })
})

interface OpenCodeTestServer {
  baseUrl: string
  promptPosts: () => number
  interruptPosts: () => number
  close: () => Promise<void>
}

async function startOpenCodeServer(
  handleSession: (res: http.ServerResponse) => void,
  handlePrompt?: (res: http.ServerResponse) => void,
): Promise<OpenCodeTestServer> {
  let promptPosts = 0
  let interruptPosts = 0
  const server = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/api/session') {
      handleSession(res)
      return
    }
    if (req.url === '/api/event') {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(': connected\n\n')
      return
    }
    if (req.url?.endsWith('/prompt') === true) {
      promptPosts += 1
      if (handlePrompt !== undefined) {
        handlePrompt(res)
        return
      }
    }
    if (req.url?.endsWith('/interrupt') === true) interruptPosts += 1
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{}')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  return {
    baseUrl: `http://127.0.0.1:${String(port)}`,
    promptPosts: () => promptPosts,
    interruptPosts: () => interruptPosts,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections()
      server.close(() => resolve())
    }),
  }
}

async function runAbortedTurn(server: OpenCodeTestServer, abortAfterMs: number): Promise<number> {
  const client = new OpenCode2HttpClient({ baseUrl: server.baseUrl })
  const controller = new AbortController()
  setTimeout(() => controller.abort(), abortAfterMs)
  const startedAt = Date.now()
  const result = await client.runTurn({
    prompt: 'Restart nginx on every host',
    accessLevel: 'full-access',
    abortSignal: controller.signal,
    sseIdleTimeoutMs: null,
  })
  expect(result.output).toBe('')
  return Date.now() - startedAt
}

describe('OpenCode 2 turn cancellation', () => {
  it('stops at once and never posts the prompt when cancelled while the session is created', async () => {
    const server = await startOpenCodeServer((res) => {
      setTimeout(() => {
        if (res.writableEnded) return
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ data: { id: 'ses_slow' } }))
      }, 2_500)
    })
    try {
      const elapsedMs = await runAbortedTurn(server, 200)
      await new Promise((resolve) => setTimeout(resolve, 2_600))
      expect(elapsedMs).toBeLessThan(1_500)
      expect(server.promptPosts()).toBe(0)
    } finally {
      await server.close()
    }
  }, 10_000)

  it('stops at once when cancelled while the session response body is still arriving', async () => {
    const server = await startOpenCodeServer((res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.write('{"data":{"id":')
      setTimeout(() => {
        if (!res.writableEnded) res.end('"ses_slow_body"}}')
      }, 2_500)
    })
    try {
      const elapsedMs = await runAbortedTurn(server, 200)
      await new Promise((resolve) => setTimeout(resolve, 2_600))
      expect(elapsedMs).toBeLessThan(1_500)
      expect(server.promptPosts()).toBe(0)
    } finally {
      await server.close()
    }
  }, 10_000)

  it('interrupts the session when cancelled after the prompt was posted', async () => {
    const server = await startOpenCodeServer(
      (res) => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ data: { id: 'ses_running' } }))
      },
      () => undefined,
    )
    try {
      const elapsedMs = await runAbortedTurn(server, 300)
      await new Promise((resolve) => setTimeout(resolve, 200))
      expect(elapsedMs).toBeLessThan(1_500)
      expect(server.promptPosts()).toBe(1)
      expect(server.interruptPosts()).toBe(1)
    } finally {
      await server.close()
    }
  }, 10_000)
})

interface OpenCodeRequestLog {
  method: string
  url: string
  body: unknown
}

async function startScriptedOpenCodeServer(
  events: ReadonlyArray<{ type: string; data: JsonObject }>,
): Promise<{ baseUrl: string; requests: OpenCodeRequestLog[]; close: () => Promise<void> }> {
  const requests: OpenCodeRequestLog[] = []
  let stream: http.ServerResponse | undefined
  const server = http.createServer((req, res) => {
    if (req.url === '/api/event') {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ id: 'evt_0', type: 'server.connected', data: {} })}\n\n`)
      stream = res
      return
    }
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8')
      const body: unknown = text.length > 0 ? JSON.parse(text) : undefined
      requests.push({ method: req.method ?? '', url: req.url ?? '', body })
      if (req.url === '/api/session') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ data: { id: 'ses_new' } }))
        return
      }
      if (req.url?.endsWith('/prompt') === true) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ data: { id: 'msg_1', type: 'user' } }))
        setTimeout(() => {
          for (const event of events) {
            const frame = JSON.stringify({ id: 'evt_scripted', created: 1, type: event.type, data: event.data })
            stream?.write(`data: ${frame}\n\n`)
          }
        }, 10)
        return
      }
      res.writeHead(204)
      res.end()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  return {
    baseUrl: `http://127.0.0.1:${String(port)}`,
    requests,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections()
      server.close(() => resolve())
    }),
  }
}

describe('OpenCode 2 turn outcomes', () => {
  it('fails the turn with the provider message when OpenCode reports the execution failed', async () => {
    const authError = { type: 'provider.auth', message: 'OpenCode Go requires an API key', status: 401 }
    const server = await startScriptedOpenCodeServer([
      { type: 'session.execution.started', data: { sessionID: 'ses_new' } },
      { type: 'session.step.failed', data: { sessionID: 'ses_new', assistantMessageID: 'msg_a', error: authError } },
      { type: 'session.execution.failed', data: { sessionID: 'ses_new', error: authError } },
    ])
    try {
      const statuses: string[] = []
      const turn = new OpenCode2HttpClient({ baseUrl: server.baseUrl }).runTurn({
        prompt: 'Reply with exactly: ok',
        model: 'opencode-go/deepseek-v4.1-flash',
        accessLevel: 'full-access',
        sseIdleTimeoutMs: 5_000,
        onDelta: (delta) => {
          if (delta.type === 'status' && delta.status !== undefined) statuses.push(delta.status)
        },
      })
      await expect(turn).rejects.toThrow('OpenCode Go requires an API key')
      expect(statuses).toEqual(['started', 'failed'])
    } finally {
      await server.close()
    }
  })

  it('reports an unavailable variant so the caller can retry with the model default', async () => {
    const server = await startScriptedOpenCodeServer([
      {
        type: 'session.execution.failed',
        data: {
          sessionID: 'ses_new',
          error: { type: 'provider.no-route', message: 'Variant unavailable for opencode-go/deepseek-v4.1-flash: bogus' },
        },
      },
    ])
    try {
      const result = await new OpenCode2HttpClient({ baseUrl: server.baseUrl }).runTurn({
        prompt: 'Reply with exactly: ok',
        model: 'opencode-go/deepseek-v4.1-flash',
        variant: 'bogus',
        accessLevel: 'full-access',
        sseIdleTimeoutMs: 5_000,
      })
      expect(result.variantUnavailable).toBe(true)
    } finally {
      await server.close()
    }
  })

  it('switches the model of a resumed session before it posts the prompt', async () => {
    const server = await startScriptedOpenCodeServer([
      { type: 'session.text.delta', data: { sessionID: 'ses_old', assistantMessageID: 'msg_a', ordinal: 0, delta: 'ok' } },
      { type: 'session.execution.succeeded', data: { sessionID: 'ses_old' } },
    ])
    try {
      const result = await new OpenCode2HttpClient({ baseUrl: server.baseUrl }).runTurn({
        prompt: 'Reply with exactly: ok',
        sessionId: 'ses_old',
        model: 'opencode-go/deepseek-v4.1-flash',
        variant: 'low',
        accessLevel: 'full-access',
        sseIdleTimeoutMs: 5_000,
      })
      expect(result).toMatchObject({ output: 'ok', sessionId: 'ses_old' })
      expect(server.requests).toEqual([
        {
          method: 'POST',
          url: '/api/session/ses_old/model',
          body: { model: { providerID: 'opencode-go', id: 'deepseek-v4.1-flash', variant: 'low' } },
        },
        { method: 'POST', url: '/api/session/ses_old/prompt', body: { text: 'Reply with exactly: ok' } },
      ])
    } finally {
      await server.close()
    }
  })

  it('fails the turn when OpenCode stops it for a reason other than a user cancel', async () => {
    const server = await startScriptedOpenCodeServer([
      { type: 'session.execution.interrupted', data: { sessionID: 'ses_new', reason: 'shutdown' } },
    ])
    try {
      const turn = new OpenCode2HttpClient({ baseUrl: server.baseUrl }).runTurn({
        prompt: 'Reply with exactly: ok',
        accessLevel: 'full-access',
        sseIdleTimeoutMs: 5_000,
      })
      await expect(turn).rejects.toThrow('OpenCode stopped the turn (shutdown)')
    } finally {
      await server.close()
    }
  })
})

describe('Assistant text around tool calls', () => {
  it('keeps OpenCode text written before a tool call apart from the text after it', async () => {
    const server = await startScriptedOpenCodeServer([
      { type: 'session.text.delta', data: { sessionID: 'ses_new', assistantMessageID: 'msg_a', ordinal: 0, delta: "I'll call the tool now." } },
      { type: 'session.tool.input.started', data: { sessionID: 'ses_new', id: 'call_1', name: 'bitsentry_list_runbooks' } },
      { type: 'session.text.delta', data: { sessionID: 'ses_new', assistantMessageID: 'msg_b', ordinal: 0, delta: 'The tool returned 0 runbooks.' } },
      { type: 'session.execution.succeeded', data: { sessionID: 'ses_new' } },
    ])
    const streamed: string[] = []
    try {
      const result = await new OpenCode2HttpClient({ baseUrl: server.baseUrl }).runTurn({
        prompt: 'How many runbooks exist?',
        model: 'opencode-go/deepseek-v4.1-flash',
        accessLevel: 'full-access',
        sseIdleTimeoutMs: 5_000,
        onDelta: (delta) => { if (delta.type === 'text' && delta.text !== undefined) streamed.push(delta.text) },
      })
      expect(result.output).toBe("I'll call the tool now.\n\nThe tool returned 0 runbooks.")
      expect(streamed.join('')).toBe(result.output)
    } finally {
      await server.close()
    }
  })

  it('keeps Claude Code text blocks on either side of a tool call apart', async () => {
    __setLoadClaudeSdkQueryForTests(() => () => ({
      async *[Symbol.asyncIterator]() {
        yield { type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } }
        yield { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: "I'll call the tool now." } } }
        yield { type: 'stream_event', event: { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_1', name: 'mcp__bitsentry__list_runbooks', input: {} } } }
        yield { type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } }
        yield { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'The tool returned 0 runbooks.' } } }
        yield { type: 'result', subtype: 'success', result: 'The tool returned 0 runbooks.' }
      },
      getContextUsage: () => Promise.resolve({ totalTokens: 0, maxTokens: 0 }),
      close: () => undefined,
    }))
    const streamed: string[] = []

    const result = await executeClaudeCode({
      prompt: 'How many runbooks exist?',
      binaryPath: 'claude',
      abortController: new AbortController(),
      onDelta: (delta) => { if (delta.type === 'text' && delta.text !== undefined) streamed.push(delta.text) },
    })

    expect(result.output).toBe("I'll call the tool now.\n\nThe tool returned 0 runbooks.")
    expect(streamed.join('')).toBe(result.output)
  })
})
