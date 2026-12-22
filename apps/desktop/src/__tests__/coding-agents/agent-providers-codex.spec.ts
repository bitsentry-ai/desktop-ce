import { chmod, mkdtemp, readFile, rm, writeFile } from 'fs/promises'
import os from 'os'
import path from 'path'
import { afterEach, describe, expect, it } from 'vitest'
import { CodexAppServerClient, executeCodex } from '@bitsentry-ce/agent-providers/codex'
import { closePooledProcesses } from '@bitsentry-ce/agent-providers/process'

const tempDirs: string[] = []

afterEach(async () => {
  await closePooledProcesses()
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function writeMockCodex(script: string): Promise<{ binaryPath: string; cwd: string; logPath: string }> {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'codex-agent-providers-spec-'))
  tempDirs.push(cwd)
  const logPath = path.join(cwd, 'messages.jsonl')
  const scriptPath = path.join(cwd, 'mock-codex.cjs')
  await writeFile(
    scriptPath,
    `
const fs = require('fs')
const readline = require('readline')
const respond = (id, result) => process.stdout.write(JSON.stringify({ id, result }) + '\\n')
const notify = (method, params) => process.stdout.write(JSON.stringify({ method, params }) + '\\n')
const log = (msg) => fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(msg) + '\\n')
${script}
`,
  )
  const binaryPath = path.join(cwd, 'codex')
  await writeFile(binaryPath, `#!/usr/bin/env node\nrequire(${JSON.stringify(scriptPath)})\n`)
  await chmod(binaryPath, 0o755)
  return { binaryPath, cwd, logPath }
}

const RESUMING_CODEX = `
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line)
  log(msg)
  if (msg.method === 'config/read') return respond(msg.id, { config: {} })
  if (msg.method === 'initialize') return respond(msg.id, { userAgent: 'codex-0.159.0' })
  if (msg.method === 'thread/unsubscribe') return respond(msg.id, {})
  if (msg.method === 'thread/resume') {
    notify('thread/tokenUsage/updated', {
      threadId: msg.params.threadId,
      tokenUsage: {
        total: { inputTokens: 900, outputTokens: 300, totalTokens: 1200 },
        last: { inputTokens: 400, outputTokens: 100, totalTokens: 500 },
      },
    })
    return respond(msg.id, { thread: { id: msg.params.threadId } })
  }
  if (msg.method === 'thread/start') return respond(msg.id, { thread: { id: 'thr-new' } })
  if (msg.method === 'turn/start') {
    const threadId = msg.params.threadId
    respond(msg.id, { turn: { id: 'turn-1' } })
    notify('thread/tokenUsage/updated', {
      threadId,
      tokenUsage: { total: { inputTokens: 1150, outputTokens: 350, totalTokens: 1500 } },
    })
    notify('item/completed', { threadId, item: { id: 'msg-1', type: 'agentMessage', text: 'Resumed answer' } })
    notify('turn/completed', { threadId, turn: { id: 'turn-1' } })
  }
})
`

describe('Codex agent provider', () => {
  it('counts only this turn on a resumed thread whose prior totals arrive while resuming', async () => {
    const mock = await writeMockCodex(RESUMING_CODEX)

    const result = await executeCodex({
      prompt: 'Continue',
      binaryPath: mock.binaryPath,
      cwd: mock.cwd,
      abortController: new AbortController(),
      resumeThreadId: 'thr-prior',
    })

    expect(result.output).toBe('Resumed answer')
    const messages = (await readFile(mock.logPath, 'utf8')).trim().split('\n')
    expect(messages.some((line) => line.includes('"thread/resume"'))).toBe(true)
    expect(result.threadId).toBe('thr-prior')
    expect(result.tokenUsage).toMatchObject({ inputTokens: 250, outputTokens: 50 })
  })

  it('rejects the pending request instead of crashing when the app-server closes its stdin', async () => {
    const mock = await writeMockCodex(`
let pending = ''
const chunk = Buffer.alloc(65536)
while (!pending.includes('\\n')) {
  const read = fs.readSync(0, chunk, 0, chunk.length, null)
  if (read === 0) break
  pending += chunk.toString('utf8', 0, read)
}
const msg = JSON.parse(pending.split('\\n')[0])
log(msg)
respond(msg.id, { userAgent: 'codex-0.159.0' })
fs.closeSync(0)
setInterval(() => {}, 1000)
`)
    const uncaught: Error[] = []
    const onUncaught = (error: Error): void => {
      uncaught.push(error)
    }
    process.on('uncaughtException', onUncaught)
    const client = new CodexAppServerClient(mock.binaryPath, mock.cwd)
    try {
      await client.start()
      await new Promise((resolve) => setTimeout(resolve, 300))

      const outcomes = await Promise.allSettled([
        client.sendRequest('thread/start', { cwd: mock.cwd, padding: 'x'.repeat(256 * 1024) }, 5_000),
        client.sendRequest('thread/start', { cwd: mock.cwd, padding: 'x'.repeat(256 * 1024) }, 5_000),
      ])

      expect(outcomes.map((outcome) => outcome.status)).toEqual(['rejected', 'rejected'])
      expect(uncaught).toEqual([])
      expect(client.isRunning).toBe(false)
      expect(await readFile(mock.logPath, 'utf8')).toContain('"initialize"')
    } finally {
      process.off('uncaughtException', onUncaught)
      await client.kill()
    }
  })
})
