import http from 'http'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'fs/promises'
import os from 'os'
import path from 'path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  __setLoadClaudeSdkQueryForTests,
  executeClaudeCode,
  normalizeClaudeEffort,
} from '@bitsentry-ce/agent-providers/claude'
import {
  CodexAppServerClient,
  CodexTurnTokenUsageTracker,
  chooseCodexApprovalResponse,
  executeCodex,
  listCodexModels,
} from '@bitsentry-ce/agent-providers/codex'
import { OpenCode2HttpClient } from '@bitsentry-ce/agent-providers/opencode'
import { closePooledProcesses } from '@bitsentry-ce/agent-providers/process'
import type { ProviderStreamDelta } from '@bitsentry-ce/agent-providers'
import type { JsonObject } from '@bitsentry-ce/core/shared/json'

const tempDirs: string[] = []

afterEach(async () => {
  __setLoadClaudeSdkQueryForTests(undefined)
  await closePooledProcesses()
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  )
})

async function createUpgradedCodexMock(): Promise<{
  binaryPath: string
  cwd: string
  logPath: string
  spawnsPath: string
  argsPath: string
}> {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'codex-upgrades-spec-'))
  tempDirs.push(cwd)
  const scriptPath = path.join(cwd, 'mock-codex.cjs')
  const logPath = path.join(cwd, 'messages.jsonl')
  const spawnsPath = path.join(cwd, 'spawns.txt')
  const argsPath = path.join(cwd, 'args.json')

  const script = `
const fs = require('fs')
const readline = require('readline')
const respond = (id, result) => process.stdout.write(JSON.stringify({ id, result }) + '\\n')
const notify = (method, params) => process.stdout.write(JSON.stringify({ method, params }) + '\\n')

fs.appendFileSync(${JSON.stringify(spawnsPath)}, process.pid + '\\n')
fs.writeFileSync(${JSON.stringify(argsPath)}, JSON.stringify(process.argv.slice(2)))

let threadCount = 0
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line)
  fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(msg) + '\\n')

  if (msg.method === 'config/read') return respond(msg.id, { config: {} })

  if (msg.method === 'initialize') return respond(msg.id, { userAgent: 'codex-0.159.0' })
  if (msg.method === 'thread/unsubscribe') return respond(msg.id, {})
  if (msg.method === 'model/list') {
    if (!msg.params?.cursor) {
      return respond(msg.id, {
        data: [{ model: 'gpt-5.4', displayName: 'GPT-5.4' }],
        nextCursor: 'page-2',
      })
    }
    return respond(msg.id, {
      data: [{ model: 'gpt-5.3-codex-spark', displayName: 'Codex Spark' }],
    })
  }
  if (msg.method === 'thread/start') {
    threadCount += 1
    return respond(msg.id, { thread: { id: 'thr-' + threadCount } })
  }
  if (msg.method === 'turn/start') {
    const threadId = msg.params.threadId
    const promptText = msg.params.input?.[0]?.text ?? ''
    respond(msg.id, { turn: { id: 'turn-' + threadId } })

    if (promptText.includes('FATAL_ERROR')) {
      notify('error', {
        threadId,
        turnId: 'turn-' + threadId,
        willRetry: false,
        error: { message: 'Upstream quota exceeded', additionalDetails: 'try later' },
      })
      return
    }

    if (promptText.includes('TRANSIENT_RETRY')) {
      notify('error', {
        threadId,
        turnId: 'turn-' + threadId,
        willRetry: true,
        error: { message: 'Temporary 503' },
      })
    }

    // Emit two steps so cumulative total grows while last resets.
    notify('thread/tokenUsage/updated', {
      threadId,
      tokenUsage: {
        total: { inputTokens: 100, outputTokens: 20, cachedInputTokens: 30, reasoningOutputTokens: 10, totalTokens: 120 },
        last: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
        modelContextWindow: 200000,
      },
    })
    notify('thread/tokenUsage/updated', {
      threadId,
      tokenUsage: {
        total: { inputTokens: 250, outputTokens: 70, cachedInputTokens: 90, reasoningOutputTokens: 25, totalTokens: 320 },
        last: { inputTokens: 150, outputTokens: 50, totalTokens: 200 },
        modelContextWindow: 200000,
      },
    })
    notify('item/completed', {
      threadId,
      item: { id: 'msg-' + threadId, type: 'agentMessage', text: 'Answer for ' + (msg.params.model || 'default') },
    })
    notify('turn/completed', { threadId, turn: { id: 'turn-' + threadId } })
  }
})
`
  await writeFile(scriptPath, script)
  const binaryPath = path.join(cwd, 'codex')
  await writeFile(binaryPath, `#!/usr/bin/env node\nrequire(${JSON.stringify(scriptPath)})\n`)
  await chmod(binaryPath, 0o755)
  return { binaryPath, cwd, logPath, spawnsPath, argsPath }
}

describe('Codex protocol & performance upgrades (T3 Code parity)', () => {
  it('sends top-level effort, reuses one app-server across model changes, handles error(willRetry), and computes cumulative total token usage', async () => {
    const mock = await createUpgradedCodexMock()

    const first = await executeCodex({
      prompt: 'TRANSIENT_RETRY check logs',
      binaryPath: mock.binaryPath,
      cwd: mock.cwd,
      model: 'gpt-5.4',
      traitValues: { effort: 'high' },
      abortController: new AbortController(),
    })

    // Second turn switches to Codex Spark on the SAME pooled app-server without restarting!
    const second = await executeCodex({
      prompt: 'Fast follow-up',
      binaryPath: mock.binaryPath,
      cwd: mock.cwd,
      model: 'gpt-5.3-codex-spark',
      traitValues: { effort: 'low' },
      abortController: new AbortController(),
    })

    expect(first.output).toBe('Answer for gpt-5.4')
    expect(second.output).toBe('Answer for gpt-5.3-codex-spark')
    expect(first.tokenUsage).toEqual({
      inputTokens: 250,
      outputTokens: 70,
      cachedInputTokens: 90,
      reasoningTokens: 25,
      contextTokens: 200,
      contextLimit: 200_000,
    })

    const spawns = (await readFile(mock.spawnsPath, 'utf8')).trim().split('\n').filter(Boolean)
    expect(spawns).toHaveLength(1)

    const args = JSON.parse(await readFile(mock.argsPath, 'utf8')) as string[]
    expect(args).toContain('thread_unload_delay_secs=0')

    const messages = (await readFile(mock.logPath, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as JsonObject)

    const init = messages.find((m) => m.method === 'initialize')
    expect(init?.params).toMatchObject({
      capabilities: {
        experimentalApi: true,
        optOutNotificationMethods: ['turn/diff/updated'],
      },
    })

    const turnStarts = messages.filter((m) => m.method === 'turn/start')
    expect(turnStarts[0]?.params).toMatchObject({
      model: 'gpt-5.4',
      effort: 'high',
    })
    expect((turnStarts[0]?.params as JsonObject).model_params).toBeUndefined()
    expect(turnStarts[1]?.params).toMatchObject({
      model: 'gpt-5.3-codex-spark',
      summary: 'none',
      effort: 'low',
    })

    // Terminal `error` notification (`willRetry: false`) fails the turn loudly.
    await expect(
      executeCodex({
        prompt: 'FATAL_ERROR trigger',
        binaryPath: mock.binaryPath,
        cwd: mock.cwd,
        abortController: new AbortController(),
      }),
    ).rejects.toThrow(/Upstream quota exceeded: try later/)
  })

  it('paginates model/list across cursor pages and supports legacy approvals & URL elicitation cancel', async () => {
    const mock = await createUpgradedCodexMock()
    const client = new CodexAppServerClient(mock.binaryPath, mock.cwd)
    try {
      await client.start()
      const models = await listCodexModels(client)
      expect(models.map((m) => m.id)).toEqual(['gpt-5.4', 'gpt-5.3-codex-spark'])
    } finally {
      await client.kill()
    }

    expect(chooseCodexApprovalResponse('execCommandApproval', {}, 'auto-accept-edits')).toEqual({
      choice: 'deny',
      result: { decision: 'denied' },
    })
    expect(chooseCodexApprovalResponse('applyPatchApproval', {}, 'auto-accept-edits')).toEqual({
      choice: 'deny',
      result: { decision: 'denied' },
    })
    expect(
      chooseCodexApprovalResponse(
        'mcpServer/elicitation/request',
        { serverName: 'oauth-server', mode: 'url', url: 'https://example.com/auth' },
        'auto-accept-edits',
        false,
        'bitsentry',
      ),
    ).toEqual({
      choice: 'deny',
      result: { action: 'cancel', content: null, _meta: null },
    })

    const tracker = new CodexTurnTokenUsageTracker()
    tracker.setBaseline({ inputTokens: 100, outputTokens: 20 })
    const delta = tracker.update({
      tokenUsage: {
        total: { inputTokens: 160, outputTokens: 55 },
        last: { inputTokens: 60, outputTokens: 35, totalTokens: 95 },
      },
    })
    expect(delta).toEqual({ inputTokens: 60, outputTokens: 35, contextTokens: 95 })

    // Resumed thread without an upfront baseline infers `total - last` on the first turn update.
    const resumedTracker = new CodexTurnTokenUsageTracker()
    resumedTracker.enableResumedBaselineInference()
    expect(
      resumedTracker.update({
        tokenUsage: {
          total: { inputTokens: 1150, outputTokens: 150 },
          last: { inputTokens: 250, outputTokens: 50, totalTokens: 300 },
        },
      }),
    ).toEqual({ inputTokens: 250, outputTokens: 50, contextTokens: 300 })
    expect(
      resumedTracker.update({
        tokenUsage: {
          total: { inputTokens: 1300, outputTokens: 210 },
          last: { inputTokens: 150, outputTokens: 60, totalTokens: 210 },
        },
      }),
    ).toEqual({ inputTokens: 400, outputTokens: 110, contextTokens: 210 })
  })
})

describe('Claude Code protocol upgrades (T3 Code parity)', () => {
  it('correlates user tool_result to tool_end, maps effort + adaptive thinking, and catches terminal_reason api_error', async () => {
    expect(normalizeClaudeEffort('ultrathink')).toBe('max')
    expect(normalizeClaudeEffort('xhigh')).toBe('xhigh')

    const seenOptions: unknown[] = []
    __setLoadClaudeSdkQueryForTests(() => ({ options }) => {
      seenOptions.push(options)
      return {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'assistant',
            message: {
              content: [{ type: 'tool_use', id: 'tu-1', name: 'Read' }],
            },
          }
          yield {
            type: 'user',
            message: {
              content: [{ type: 'tool_result', tool_use_id: 'tu-1', is_error: false }],
            },
          }
          yield {
            type: 'rate_limit_event',
            rate_limit_info: { status: 'allowed_warning', rateLimitType: 'five_hour' },
          }
          yield {
            type: 'result',
            subtype: 'success',
            result: 'Done',
          }
        },
        getContextUsage: () => Promise.resolve({ totalTokens: 0, maxTokens: 0 }),
        close: () => {},
      }
    })

    const deltas: ProviderStreamDelta[] = []
    const anomalies: string[] = []
    const result = await executeClaudeCode({
      prompt: 'Inspect file',
      binaryPath: 'claude',
      effort: 'ultrathink',
      abortController: new AbortController(),
      onDelta: (delta) => deltas.push(delta),
      debug: {
        recordEvent: () => {},
        recordAnomaly: (stage) => anomalies.push(stage),
      },
    })

    expect(result.output).toBe('Done')
    expect(seenOptions[0]).toMatchObject({
      effort: 'max',
      thinking: { type: 'adaptive', display: 'summarized' },
    })
    expect(deltas).toContainEqual({ type: 'tool_start', toolName: 'Read', status: 'started' })
    expect(deltas).toContainEqual({ type: 'tool_end', toolName: 'Read', status: 'completed' })
    expect(anomalies).toContain('claude.rate_limit_event')

    // Verify `terminal_reason: 'api_error'` on a `success` result throws instead of silently succeeding.
    __setLoadClaudeSdkQueryForTests(() => () => ({
      async *[Symbol.asyncIterator]() {
        yield { type: 'assistant', error: 'server_error', message: { content: [{ type: 'text', text: 'API Error: Overloaded upstream' }] } }
        yield {
          type: 'result',
          subtype: 'success',
          terminal_reason: 'api_error',
          error: 'Overloaded upstream',
        }
      },
      getContextUsage: () => Promise.resolve({ totalTokens: 0, maxTokens: 0 }),
      close: () => {},
    }))

    const shown: ProviderStreamDelta[] = []
    await expect(
      executeClaudeCode({
        prompt: 'Trigger api error',
        binaryPath: 'claude',
        abortController: new AbortController(),
        onDelta: (delta) => shown.push(delta),
      }),
    ).rejects.toMatchObject({ name: 'ProviderReplyError', message: expect.stringMatching(/api_error.*Overloaded upstream/) })
    expect(JSON.stringify(shown)).not.toContain('Overloaded upstream')
  })
})

describe('OpenCode 2 HTTP+SSE client (T3 Code parity)', () => {
  it('streams SSE events, handles permissions, steers live turns, and tracks tokens over real HTTP', async () => {
    const receivedPrompts: Array<JsonObject> = []
    const createdSessions: Array<JsonObject> = []
    const permissionReplies: Array<{ reqId: string; body: JsonObject }> = []
    let sseResponse: http.ServerResponse | undefined

    const server = http.createServer((req, res) => {
      const auth = req.headers.authorization
      const expected = `Basic ${Buffer.from('opencode:secret-pass', 'utf8').toString('base64')}`
      if (auth !== expected) {
        res.writeHead(401)
        res.end('Unauthorized')
        return
      }

      if (req.method === 'GET' && req.url === '/api/info') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ version: '2.5.1', pid: 1, urls: [], paths: { tmp: '/tmp' } }))
        return
      }

      if (req.method === 'GET' && req.url === '/api/event') {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.flushHeaders()
        sseResponse = res
        return
      }

      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => chunks.push(chunk))
      req.on('end', () => {
        const body = chunks.length > 0 ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as JsonObject) : {}

        if (req.method === 'POST' && req.url === '/api/session') {
          createdSessions.push(body)
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ data: { id: 'ses_http1', model: body.model, location: body.location } }))
          return
        }

        if (req.method === 'POST' && req.url === '/api/session/ses_http1/prompt') {
          receivedPrompts.push(body)
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ data: { id: 'msg_1', sessionID: 'ses_http1', type: 'user', payload: { text: body.text } } }))

          if (body.delivery !== 'steer') {
            setTimeout(() => {
              const sendSse = (type: string, data: JsonObject) => {
                const frame = JSON.stringify({ id: 'evt_scripted', created: Date.now(), type, data })
                sseResponse?.write(`data: ${frame}\n\n`)
              }
              const other = { sessionID: 'ses_other', assistantMessageID: 'msg_x', ordinal: 0 }
              sendSse('session.text.delta', { ...other, delta: 'from another session' })
              sendSse('session.execution.started', { sessionID: 'ses_http1' })
              sendSse('session.reasoning.delta', { sessionID: 'ses_http1', assistantMessageID: 'msg_a', ordinal: 0, delta: 'Thinking...' })
              sendSse('session.tool.input.started', { sessionID: 'ses_http1', assistantMessageID: 'msg_a', id: 'call_1', name: 'bitsentry_list_runbooks' })
              sendSse('session.tool.called', { sessionID: 'ses_http1', assistantMessageID: 'msg_a', id: 'call_1', input: {} })
              sendSse('permission.asked', { id: 'per_1', sessionID: 'ses_http1', action: 'bitsentry_list_runbooks', resources: ['*'] })
              sendSse('permission.asked', { id: 'per_2', sessionID: 'ses_http1', action: 'bash', resources: ['rm -rf /'] })
              sendSse('session.tool.success', { sessionID: 'ses_http1', assistantMessageID: 'msg_a', id: 'call_1', content: [] })
              sendSse('session.tool.input.started', { sessionID: 'ses_http1', assistantMessageID: 'msg_a', id: 'call_2', name: 'read' })
              sendSse('session.tool.failed', { sessionID: 'ses_http1', assistantMessageID: 'msg_a', id: 'call_2', error: { type: 'x', message: 'nope' }, content: [] })
              sendSse('session.text.delta', { sessionID: 'ses_http1', assistantMessageID: 'msg_a', ordinal: 1, delta: 'Hello over HTTP+SSE' })
              sendSse('session.step.ended', {
                sessionID: 'ses_http1',
                assistantMessageID: 'msg_a',
                finish: 'stop',
                cost: 0,
                tokens: { input: 80, output: 15, reasoning: 5, cache: { read: 20, write: 10 } },
              })
              sendSse('session.execution.succeeded', { sessionID: 'ses_http1' })
            }, 25)
          }
          return
        }

        const permMatch = /^\/api\/session\/ses_http1\/permission\/([^/]+)\/reply$/.exec(req.url ?? '')
        if (req.method === 'POST' && permMatch !== null) {
          permissionReplies.push({ reqId: permMatch[1], body })
          res.writeHead(204)
          res.end()
          return
        }

        res.writeHead(404)
        res.end()
      })
    })

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    const port = typeof address === 'object' && address !== null ? address.port : 0
    const client = new OpenCode2HttpClient({
      baseUrl: `http://127.0.0.1:${String(port)}`,
      password: 'secret-pass',
      directory: '/srv/incident',
    })

    try {
      const info = await client.probeInfo()
      expect(info?.version).toBe('2.5.1')

      const deltas: ProviderStreamDelta[] = []
      let steered = false
      const result = await client.runTurn({
        prompt: 'Check status',
        model: 'openrouter/openai/gpt-5',
        variant: 'high',
        accessLevel: 'auto-accept-edits',
        allowedToolNames: new Set(['bitsentry_list_runbooks']),
        onDelta: (delta) => {
          deltas.push(delta)
          if (delta.type === 'steer_handle' && delta.steer !== null && !steered) {
            steered = true
            void delta.steer('Focus on nginx')
          }
        },
      })

      expect(result.output).toBe('Hello over HTTP+SSE')
      expect(result.sessionId).toBe('ses_http1')
      expect(result.tokenUsage).toEqual({
        inputTokens: 80,
        outputTokens: 15,
        cachedInputTokens: 20,
        cacheCreationTokens: 10,
        reasoningTokens: 5,
        contextTokens: 125,
      })
      expect(deltas).toContainEqual({ type: 'reasoning', text: 'Thinking...' })
      expect(deltas).toContainEqual({ type: 'tool_start', toolName: 'bitsentry_list_runbooks', status: 'started' })
      expect(deltas).toContainEqual({ type: 'tool_end', toolName: 'bitsentry_list_runbooks', status: 'completed' })
      expect(deltas).toContainEqual({ type: 'tool_end', toolName: 'read', status: 'failed' })
      expect(createdSessions).toEqual([
        { model: { providerID: 'openrouter', id: 'openai/gpt-5', variant: 'high' }, location: { directory: '/srv/incident' } },
      ])
      expect(receivedPrompts[0]).toEqual({ text: 'Check status' })

      await vi.waitFor(() => {
        expect(receivedPrompts).toContainEqual({ text: 'Focus on nginx', delivery: 'steer' })
        expect(permissionReplies).toContainEqual({ reqId: 'per_1', body: { decision: 'once' } })
        expect(permissionReplies).toContainEqual({ reqId: 'per_2', body: { decision: 'reject' } })
      })
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('cancels cleanly when aborted during /api/session without ever posting /prompt', async () => {
    let promptPosts = 0
    const server = http.createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/api/session') {
        setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ data: { id: 'ses_slow' } }))
          }
        }, 300)
        return
      }
      if (req.url?.endsWith('/prompt')) {
        promptPosts += 1
      }
      res.writeHead(200)
      res.end('{}')
    })

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    const port = typeof address === 'object' && address !== null ? address.port : 0
    const client = new OpenCode2HttpClient({
      baseUrl: `http://127.0.0.1:${String(port)}`,
    })

    try {
      const controller = new AbortController()
      setTimeout(() => controller.abort(), 40)
      const result = await client.runTurn({
        prompt: 'Must not run',
        accessLevel: 'full-access',
        abortSignal: controller.signal,
      })
      expect(result.output).toBe('')
      expect(promptPosts).toBe(0)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})
