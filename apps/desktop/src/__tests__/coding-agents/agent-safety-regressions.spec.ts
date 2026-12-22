import http from 'http'
import { mkdtemp, rm, writeFile } from 'fs/promises'
import os from 'os'
import path from 'path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AcpClient } from '@bitsentry-ce/agent-providers/acp'
import { chooseCodexApprovalResponse } from '@bitsentry-ce/agent-providers/codex'
import { OpenCode2HttpClient } from '@bitsentry-ce/agent-providers/opencode'
import { createCodingAgentsProcessEnv } from '@bitsentry-ce/agent-providers/process'
import {
  AgentRuntimeService,
  type AgentRuntimeLlmAdapter,
  type AgentRuntimeRunbookGateway,
} from '@bitsentry-ce/coding-agents/agent-runtime.service'
import type { AccessLevel } from '@bitsentry-ce/agent-providers'
import type {
  RunbookExecutionRecord,
  RunbookRecord,
} from '@bitsentry-ce/core/features/runbooks/desktop-runbook-ce.types'

const tempDirs: string[] = []
const activeServers: http.Server[] = []

afterEach(async () => {
  await Promise.all(
    activeServers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve())
        }),
    ),
  )
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  )
})

function startHttpServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler)
    activeServers.push(server)
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (address === null || typeof address === 'string') {
        reject(new Error('Expected TCP address'))
        return
      }
      resolve(`http://127.0.0.1:${String(address.port)}`)
    })
  })
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

describe('agent safety regressions', () => {
  it('never auto-approves Codex commands or non-host requests outside full-access', () => {
    expect(chooseCodexApprovalResponse('item/commandExecution/requestApproval', {}, 'runbook-only')?.choice).toBe('deny')
    expect(chooseCodexApprovalResponse('item/commandExecution/requestApproval', {}, 'auto-accept-edits')?.choice).toBe('deny')
    expect(chooseCodexApprovalResponse('item/commandExecution/requestApproval', {}, 'full-access')?.choice).toBe('allow-full-access')

    expect(chooseCodexApprovalResponse('execCommandApproval', {}, 'auto-accept-edits')?.choice).toBe('deny')
    expect(chooseCodexApprovalResponse('execCommandApproval', {}, 'full-access')?.choice).toBe('allow-full-access')

    expect(chooseCodexApprovalResponse('item/fileChange/requestApproval', {}, 'runbook-only')?.choice).toBe('deny')
    expect(chooseCodexApprovalResponse('item/fileChange/requestApproval', {}, 'auto-accept-edits')?.choice).toBe('deny')
    expect(chooseCodexApprovalResponse('item/fileChange/requestApproval', {}, 'full-access')?.choice).toBe('allow-file-change')

    expect(
      chooseCodexApprovalResponse(
        'mcpServer/elicitation/request',
        { serverName: 'other_mcp', mode: 'form', requestedSchema: { type: 'object', properties: {} } },
        'full-access',
        false,
        'bitsentry_host',
      )?.choice,
    ).toBe('deny')
  })

  it('denies unapproved OpenCode 2 shell and edit permissions outside allowed levels', async () => {
    const runPermissionsTurn = async (accessLevel: AccessLevel) => {
      const replies = new Map<string, string>()
      const asked = [
        { id: 'p-read', action: 'read' },
        { id: 'p-edit', action: 'edit' },
        { id: 'p-bash', action: 'bash' },
        { id: 'p-host', action: 'bitsentry_execute_runbook' },
      ]
      let sseRes: http.ServerResponse | undefined

      const baseUrl = await startHttpServer((req, res) => {
        const url = req.url ?? '/'
        if (req.method === 'GET' && url === '/api/event') {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' })
          res.flushHeaders()
          sseRes = res
          return
        }
        const chunks: Buffer[] = []
        req.on('data', (chunk: Buffer) => chunks.push(chunk))
        req.on('end', () => {
          if (req.method === 'POST' && url === '/api/session') {
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ data: { id: 'ses-1' } }))
            return
          }
          if (req.method === 'POST' && url === '/api/session/ses-1/prompt') {
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ data: { id: 'msg-1', sessionID: 'ses-1' } }))
            for (const item of asked) {
              const payload = JSON.stringify({
                type: 'permission.asked',
                data: { sessionID: 'ses-1', id: item.id, action: item.action, resources: ['*'] },
              })
              sseRes?.write(`data: ${payload}\n\n`)
            }
            return
          }
          const match = /^\/api\/session\/ses-1\/permission\/([^/]+)\/reply$/.exec(url)
          if (req.method === 'POST' && match !== null) {
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { decision: string }
            replies.set(match[1], body.decision)
            res.writeHead(204)
            res.end()
            if (replies.size === asked.length) {
              sseRes?.write(`data: ${JSON.stringify({ type: 'session.execution.succeeded', data: { sessionID: 'ses-1' } })}\n\n`)
              sseRes?.end()
            }
            return
          }
          res.writeHead(404)
          res.end()
        })
      })

      const client = new OpenCode2HttpClient({ baseUrl })
      await client.runTurn({
        prompt: 'check permissions',
        accessLevel,
        allowedToolNames: new Set(['bitsentry_execute_runbook']),
      })
      return Object.fromEntries(replies)
    }

    expect(await runPermissionsTurn('runbook-only')).toEqual({
      'p-read': 'reject',
      'p-edit': 'reject',
      'p-bash': 'reject',
      'p-host': 'once',
    })
    expect(await runPermissionsTurn('auto-accept-edits')).toEqual({
      'p-read': 'once',
      'p-edit': 'reject',
      'p-bash': 'reject',
      'p-host': 'once',
    })
    expect(await runPermissionsTurn('full-access')).toEqual({
      'p-read': 'once',
      'p-edit': 'once',
      'p-bash': 'once',
      'p-host': 'once',
    })
  })

  it('keeps host secrets out of a spawned CLI child process and kills it on cancel even if it ignores SIGTERM', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'agent-safety-cli-'))
    tempDirs.push(dir)
    const scriptPath = path.join(dir, 'fake-cli.cjs')
    await writeFile(
      scriptPath,
      [
        'process.on("SIGTERM", () => {})',
        'const leaked = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "AWS_SECRET_ACCESS_KEY", "GITHUB_TOKEN", "DATABASE_URL"].filter((k) => Boolean(process.env[k]))',
        'process.stderr.write("x".repeat(8180) + " sk-ant-api03-SECRETTO")',
        'setTimeout(() => process.stderr.write("KENVALUE999999 end\\n"), 100)',
        'process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "ready", params: { pid: process.pid, leaked } }) + "\\n")',
        'setInterval(() => {}, 10_000)',
      ].join('\n'),
      'utf8',
    )

    const env = createCodingAgentsProcessEnv({
      ...process.env,
      ANTHROPIC_API_KEY: 'sk-ant-must-not-leak',
      OPENAI_API_KEY: 'sk-openai-must-not-leak',
      AWS_SECRET_ACCESS_KEY: 'aws-must-not-leak',
      GITHUB_TOKEN: 'ghp-must-not-leak',
      DATABASE_URL: 'postgres://secret@localhost/db',
    })
    const client = new AcpClient({ command: process.execPath, args: [scriptPath], cwd: dir, env })

    const readyPromise = new Promise<{ pid: number; leaked: string[] }>((resolve) => {
      client.on('notification', (msg: { method: string; params?: { pid: number; leaked: string[] } }) => {
        if (msg.method === 'ready' && msg.params !== undefined) resolve(msg.params)
      })
    })

    try {
      await client.start()
      const ready = await readyPromise
      expect(ready.leaked).toEqual([])
      await vi.waitFor(() => {
        expect(client.getStderrTail()).toContain('[REDACTED_KEY] end')
      })
      expect(client.getStderrTail()).not.toContain('KENVALUE999999')

      const pendingError = client
        .sendRequest('session/prompt', {}, { timeoutMs: 30_000 })
        .then(() => null, (err: unknown) => err)
      await client.kill()
      expect(await pendingError).toBeInstanceOf(Error)
      expect(isProcessAlive(ready.pid)).toBe(false)
    } finally {
      await client.kill()
    }
  })

  it('does not run a runbook on blockers or passing mentions, and runs direct requests', async () => {
    const runbooks: RunbookRecord[] = [
      {
        id: 'rb-health',
        title: 'Health Check',
        description: 'Checks service health',
        revisionNumber: 1,
        createdAt: '2026-05-26T00:00:00.000Z',
        updatedAt: '2026-05-26T00:00:00.000Z',
        actions: [{ id: 'act-1', type: 'llm', title: 'Check health', prompt: 'Inspect health.' }],
      },
      {
        id: 'rb-backup',
        title: 'Run Database Backup',
        description: 'Runs database backup',
        revisionNumber: 1,
        createdAt: '2026-05-26T00:00:00.000Z',
        updatedAt: '2026-05-26T00:00:00.000Z',
        actions: [{ id: 'act-2', type: 'llm', title: 'Run backup', prompt: 'Backup DB.' }],
      },
    ]
    const executions = new Map<string, RunbookExecutionRecord>(
      runbooks.map((rb) => [
        rb.id,
        {
          executionId: `exec-${rb.id}`,
          runbookId: rb.id,
          runbookTitle: rb.title,
          status: 'completed',
          source: 'agent',
          startedAt: '2026-05-26T00:00:00.000Z',
          completedAt: '2026-05-26T00:00:01.000Z',
          steps: [{ actionId: rb.actions[0].id, order: 1, type: 'llm', title: rb.title, status: 'completed', output: 'Done.' }],
        },
      ]),
    )

    const didRunbookRun = async (prompt: string): Promise<boolean> => {
      const start = vi.fn().mockImplementation((req: { runbookId: string }) => {
        const rb = runbooks.find((item) => item.id === req.runbookId) ?? runbooks[0]
        const execution = executions.get(rb.id) ?? executions.values().next().value
        return Promise.resolve({
          executionId: execution?.executionId ?? 'exec-1',
          resultId: `res-${rb.id}`,
          runbook: { id: rb.id, title: rb.title, revisionNumber: 1 },
          execution,
          deduplicated: false,
        })
      })
      const llmAdapter: AgentRuntimeLlmAdapter = {
        chatWithTools: vi.fn().mockResolvedValue({ content: 'Done.', toolCalls: [] }),
      }
      const gateway: AgentRuntimeRunbookGateway = {
        listExecutable: vi.fn().mockResolvedValue(runbooks),
        getRunbookContext: vi.fn(),
        start,
        get: vi.fn().mockImplementation((executionId: string) =>
          Promise.resolve([...executions.values()].find((item) => item.executionId === executionId) ?? null),
        ),
        getLatestForIncidentThread: vi.fn().mockResolvedValue(null),
        waitForCompletion: vi.fn().mockImplementation((executionId: string) =>
          Promise.resolve([...executions.values()].find((item) => item.executionId === executionId) ?? null),
        ),
        subscribe: () => () => undefined,
        cancel: vi.fn().mockResolvedValue(undefined),
      }
      const runtime = new AgentRuntimeService(() => null, llmAdapter, gateway)
      try {
        const sessionId = await runtime.start({ prompt, llm: { providerKey: 'openai', model: 'gpt-5' } })
        await vi.waitFor(() => {
          expect(runtime.getStatus(sessionId).state).not.toBe('RUNNING')
        })
        return start.mock.calls.length > 0
      } finally {
        await runtime.destroy()
      }
    }

    for (const shouldNotRun of [
      'explain this stack trace from postgres',
      'do not run Health Check',
      "don't execute Health Check",
      'should we run Health Check?',
      'the Health Check team owns this service',
      'the Run Database Backup owner left',
      'what did Health Check find?',
      'show Health Check output',
      'What does Health Check do?',
      'How do I run Health Check?',
      'What happens if I run Health Check?',
      'Explain Health Check to me and tell me who can start it.',
      'Run Health Check? No, tell me what it does first.',
      'Start Health Check documentation.',
      'Can you run Health Check on a schedule?',
      'Run Health Check at 22:00 tonight.',
      '> Run Health Check\nWhat does this step mean',
    ]) {
      expect(await didRunbookRun(shouldNotRun), shouldNotRun).toBe(false)
    }

    for (const shouldRun of [
      'run Health Check',
      're-run Health Check',
      'Run Database Backup',
      'Please run database backup now',
      'Can you please run the Health Check runbook now?',
      'run health check and tell me what it says',
    ]) {
      expect(await didRunbookRun(shouldRun), shouldRun).toBe(true)
    }
  })
})
