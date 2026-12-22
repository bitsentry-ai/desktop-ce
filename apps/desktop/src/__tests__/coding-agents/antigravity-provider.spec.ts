import { isJsonObject, jsonValueSchema, type JsonObject, type JsonValue } from '@bitsentry-ce/core/shared/json'
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'fs/promises'
import os from 'os'
import path from 'path'
import { afterEach, describe, expect, it } from 'vitest'
import { executeAntigravity, isAntigravityHostToolCall } from '@bitsentry-ce/coding-agents/antigravity-provider.service'
import { decideAcpPermission, type AcpPermissionResponse } from '@bitsentry-ce/agent-providers/acp'
import type { AccessLevel } from '@bitsentry-ce/agent-providers'
import { parseAntigravityAuthStatus } from '@bitsentry-ce/coding-agents/cli-probe.service'
import { getHostTools } from '@bitsentry-ce/core/features/agent-runtime'
import { setCodingAgentsLoggerForTesting } from '@bitsentry-ce/coding-agents/logger'
import { HOST_MCP_SERVER_NAME } from '@bitsentry-ce/coding-agents/host-mcp-server.service'

const tmpDirs: string[] = []

interface LoggedAntigravityMessage {
  method?: string
  params?: unknown
  argv?: string[]
  settings?: unknown
}

const DEFAULT_ANTIGRAVITY_CONFIG_OPTIONS = [
  {
    id: 'model',
    type: 'select',
    category: 'model',
    name: 'Model',
    currentValue: 'gemini-4-neon',
    options: [
      { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
      { value: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' },
    ],
  },
  {
    id: 'thought_level',
    type: 'select',
    category: 'thought_level',
    name: 'Thought level',
    currentValue: 'high',
    options: [
      { value: 'low', name: 'Low' },
      { value: 'medium', name: 'Medium' },
      { value: 'high', name: 'High' },
      { value: 'xhigh', name: 'Extra high' },
    ],
  },
]

interface MockAntigravityOptions {
  rejectModelSelection?: boolean
  requireSignIn?: boolean
  holdPrompt?: boolean
  toolCallBetweenMessages?: boolean
}

function parseJsonLine(line: string): JsonValue {
  return jsonValueSchema.parse(JSON.parse(line))
}

function parseLoggedMessage(line: string): LoggedAntigravityMessage {
  const parsed = parseJsonLine(line)
  if (!isJsonObject(parsed)) {
    throw new Error(`Expected logged Antigravity message object: ${line}`)
  }
  return parsed
}

function getMessageParams(message: LoggedAntigravityMessage): JsonObject | undefined {
  if (isJsonObject(message.params)) return message.params
  return undefined
}

async function readLoggedMessages(logPath: string): Promise<LoggedAntigravityMessage[]> {
  const contents = await readFile(logPath, 'utf8').catch(() => '')
  return contents
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => parseLoggedMessage(line))
}

async function pathExists(target: string): Promise<boolean> {
  return stat(target).then(() => true, () => false)
}

async function createMockAntigravity(
  options: MockAntigravityOptions = {},
): Promise<{ binaryPath: string; logPath: string; cwd: string }> {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'antigravity-provider-'))
  tmpDirs.push(cwd)

  const logPath = path.join(cwd, 'messages.jsonl')
  const script = `
const fs = require('fs')
const readline = require('readline')

const logPath = ${JSON.stringify(logPath)}
const logMessage = (message) => {
  fs.appendFileSync(logPath, JSON.stringify(message) + '\\n')
}
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n')
const rejectModelSelection = ${JSON.stringify(options.rejectModelSelection === true)}
const requireSignIn = ${JSON.stringify(options.requireSignIn === true)}
const holdPrompt = ${JSON.stringify(options.holdPrompt === true)}
const toolCallBetweenMessages = ${JSON.stringify(options.toolCallBetweenMessages === true)}

const argv = process.argv.slice(2)
logMessage({ argv })
if (argv[0] !== 'acp') {
  process.exit(64)
}
const geminiDirIndex = argv.indexOf('--gemini-dir')
if (geminiDirIndex >= 0) {
  fs.mkdirSync(argv[geminiDirIndex + 1], { recursive: true })
  const settingsPath = argv[geminiDirIndex + 1] + '/antigravity-cli/settings.json'
  if (fs.existsSync(settingsPath)) logMessage({ settings: JSON.parse(fs.readFileSync(settingsPath, 'utf8')) })
}

let pendingPromptId
const rl = readline.createInterface({ input: process.stdin })
rl.on('line', (line) => {
  const message = JSON.parse(line)
  logMessage(message)

  if (message.method === 'initialize') {
    send({
      id: message.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { mcpCapabilities: { http: true } },
        authMethods: [{ id: 'oauth-personal', name: 'Sign in with Google' }],
      },
    })
    return
  }

  if (message.method === 'session/new') {
    if (requireSignIn) {
      send({ id: message.id, error: { code: -32000, message: 'Authentication required' } })
      return
    }
    send({ id: message.id, result: { sessionId: 'session-1', configOptions: ${JSON.stringify(DEFAULT_ANTIGRAVITY_CONFIG_OPTIONS)} } })
    return
  }

  if (message.method === 'session/set_config_option' || message.method === 'session/set_model') {
    const isModel = message.method === 'session/set_model' || message.params.configId === 'model'
    if (rejectModelSelection && isModel) {
      send({ id: message.id, error: { code: -32602, message: 'Invalid model value' } })
      return
    }
    send({ id: message.id, result: {} })
    return
  }

  if (message.method === 'session/cancel' && pendingPromptId !== undefined) {
    send({ id: pendingPromptId, result: { stopReason: 'cancelled' } })
    return
  }

  if (message.method === 'session/prompt') {
    if (holdPrompt) {
      pendingPromptId = message.id
      send({
        method: 'session/update',
        params: { sessionId: 'session-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'working' } } },
      })
      return
    }
    if (toolCallBetweenMessages) {
      const update = (value) => send({ method: 'session/update', params: { sessionId: 'session-1', update: value } })
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: "I'll call the tool now." } })
      update({ sessionUpdate: 'tool_call', toolCallId: 'call-1', title: 'MCP Tool list_runbooks', kind: 'execute', status: 'pending' })
      update({ sessionUpdate: 'tool_call_update', toolCallId: 'call-1', status: 'completed' })
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'The tool returned 0 runbooks.' } })
      send({ id: message.id, result: { stopReason: 'end_turn' } })
      return
    }
    send({
      method: 'session/update',
      params: { sessionId: 'session-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } } },
    })
    send({ id: message.id, result: { stopReason: 'end_turn' } })
  }
})
`

  if (process.platform === 'win32') {
    const scriptPath = path.join(cwd, 'mock-agy.cjs')
    await writeFile(scriptPath, script)
    const binaryPath = path.join(cwd, 'agy.cmd')
    await writeFile(binaryPath, `@"${process.execPath}" "${scriptPath}" %*\r\n`)
    return { binaryPath, logPath, cwd }
  }

  const binaryPath = path.join(cwd, 'agy')
  await writeFile(binaryPath, `#!/usr/bin/env node\n${script}`)
  await chmod(binaryPath, 0o755)
  return { binaryPath, logPath, cwd }
}

function loggedGeminiDir(messages: LoggedAntigravityMessage[]): string | undefined {
  const argv = messages.find((message) => message.argv !== undefined)?.argv
  if (argv === undefined) return undefined
  return argv[argv.indexOf('--gemini-dir') + 1]
}

afterEach(async () => {
  await Promise.all(tmpDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
  setCodingAgentsLoggerForTesting({ info: () => {}, warn: () => {}, error: () => {} })
})

const permissionOptions = [
  { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
  { optionId: 'allow-always', name: 'Allow always', kind: 'allow_always' },
  { optionId: 'reject-once', name: 'Reject once', kind: 'reject_once' },
  { optionId: 'reject-always', name: 'Reject always', kind: 'reject_always' },
]

function liveAntigravityMcpPermissionRequest(serverName: string, toolName: string) {
  return {
    sessionId: 'antigravity-session-live-shape',
    toolCall: {
      toolCallId: 'tool-call-1',
      name: 'call_mcp_tool',
      kind: 'execute',
      status: 'pending',
      title: `MCP Tool ${toolName}`,
      rawInput: { ServerName: serverName, ToolName: toolName, Arguments: {} },
    },
    options: [
      { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
      { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
    ],
  }
}

async function antigravityPermission(params: unknown, accessLevel: AccessLevel, aborted = false): Promise<AcpPermissionResponse> {
  const { response } = await decideAcpPermission(params, {
    accessLevel,
    isAllowedToolCall: isAntigravityHostToolCall,
    customDecider: () => (aborted ? { outcome: { outcome: 'cancelled' } } : undefined),
  })
  return response
}

const ALLOW = { outcome: { outcome: 'selected', optionId: 'allow' } }
const DENY = { outcome: { outcome: 'selected', optionId: 'deny' } }

describe('Antigravity permission policy', async () => {
  it('chooses ACP permission options from access level and tool kind', async () => {
    expect(await antigravityPermission(
      { toolCall: { toolCallId: 'edit-1', kind: 'edit', title: 'Edit file' }, options: permissionOptions },
      'auto-accept-edits',
    )).toEqual({ outcome: { outcome: 'selected', optionId: 'reject-once' } })
    expect(await antigravityPermission(
      { toolCall: { toolCallId: 'bash-1', kind: 'execute', title: 'Run shell command' }, options: permissionOptions },
      'auto-accept-edits',
    )).toEqual({ outcome: { outcome: 'selected', optionId: 'reject-once' } })
    expect(await antigravityPermission(
      { toolCall: { toolCallId: 'bash-1', kind: 'execute', title: 'Run shell command' }, options: permissionOptions },
      'full-access',
    )).toEqual({ outcome: { outcome: 'selected', optionId: 'allow-once' } })
  })

  it('allows every BitSentry host tool through the live call_mcp_tool shape', async () => {
    for (const hostTool of getHostTools()) {
      expect(await antigravityPermission(
        liveAntigravityMcpPermissionRequest(HOST_MCP_SERVER_NAME, hostTool.name),
        'auto-accept-edits',
      )).toEqual(ALLOW)
    }
  })

  it('rejects a tool of the same name on another MCP server', async () => {
    const hostTool = getHostTools()[0]
    expect(hostTool).toBeDefined()
    expect(await antigravityPermission(
      liveAntigravityMcpPermissionRequest('other-server', hostTool!.name),
      'auto-accept-edits',
    )).toEqual(DENY)
  })

  it('rejects a BitSentry server tool that is not a host tool', async () => {
    expect(await antigravityPermission(
      liveAntigravityMcpPermissionRequest(HOST_MCP_SERVER_NAME, 'run_shell_command'),
      'auto-accept-edits',
    )).toEqual(DENY)
  })

  it('does not let a built-in call spoof host tool identity through its title or input', async () => {
    const hostTool = getHostTools()[0]
    expect(hostTool).toBeDefined()
    const request = liveAntigravityMcpPermissionRequest(HOST_MCP_SERVER_NAME, hostTool!.name)
    expect(await antigravityPermission(
      { ...request, toolCall: { ...request.toolCall, name: 'run_command' } },
      'auto-accept-edits',
    )).toEqual(DENY)
    expect(await antigravityPermission(
      { ...request, toolCall: { ...request.toolCall, rawInput: { Arguments: {} } } },
      'auto-accept-edits',
    )).toEqual(DENY)
  })

  it('rejects an untyped built-in terminal call even when its command says update', async () => {
    expect(await antigravityPermission(
      {
        toolCall: { toolCallId: 'terminal-1', name: 'terminal', title: 'Update the CLI', rawInput: { command: 'agy update' } },
        options: permissionOptions,
      },
      'auto-accept-edits',
    )).toEqual({ outcome: { outcome: 'selected', optionId: 'reject-once' } })
  })

  it('keeps automatic full-access approvals scoped to a single request', async () => {
    expect(await antigravityPermission(
      {
        toolCall: { toolCallId: 'bash-1', kind: 'execute', title: 'Run shell command' },
        options: [
          { optionId: 'allow-always', name: 'Allow always', kind: 'allow_always' },
          { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
        ],
      },
      'full-access',
    )).toEqual({ outcome: { outcome: 'selected', optionId: 'allow-once' } })
  })

  it('cancels pending permission requests during abort', async () => {
    expect(await antigravityPermission(
      { toolCall: { toolCallId: 'edit-1', kind: 'edit', title: 'Edit file' }, options: permissionOptions },
      'full-access',
      true,
    )).toEqual({ outcome: { outcome: 'cancelled' } })
  })
})

describe('Antigravity execution', () => {
  it.each([
    ['auto-accept-edits', [{ permissions: { deny: ['write_file(*)', 'command(*)', 'unsandboxed(*)'] } }]],
    ['full-access', []],
  ] satisfies [AccessLevel, unknown[]][])('denies writes in the settings of the CLI itself at %s', async (accessLevel, settings) => {
    const mock = await createMockAntigravity()
    await executeAntigravity({ prompt: 'Summarize', binaryPath: mock.binaryPath, abortController: new AbortController(), cwd: mock.cwd, accessLevel })
    expect((await readLoggedMessages(mock.logPath)).flatMap((message) => message.settings ?? [])).toEqual(settings)
  })

  it('runs in a config folder of its own and removes it after the turn', async () => {
    const mock = await createMockAntigravity()

    await expect(executeAntigravity({
      prompt: 'Summarize the incident',
      binaryPath: mock.binaryPath,
      abortController: new AbortController(),
      cwd: mock.cwd,
    })).resolves.toMatchObject({ output: 'done', sessionId: 'session-1' })

    const geminiDir = loggedGeminiDir(await readLoggedMessages(mock.logPath))
    expect(geminiDir).toBeDefined()
    expect(path.basename(path.dirname(geminiDir!))).toMatch(/^bitsentry-antigravity-/)
    expect(geminiDir!.startsWith(path.join(os.homedir(), '.gemini'))).toBe(false)
    expect(await pathExists(path.dirname(geminiDir!))).toBe(false)
  })

  it('keeps text written before a tool call apart from the text after it', async () => {
    const mock = await createMockAntigravity({ toolCallBetweenMessages: true })
    const streamed: string[] = []

    const result = await executeAntigravity({
      prompt: 'How many runbooks exist?',
      binaryPath: mock.binaryPath,
      abortController: new AbortController(),
      cwd: mock.cwd,
      onDelta: (delta) => { if (delta.type === 'text' && delta.text !== undefined) streamed.push(delta.text) },
    })

    expect(result.output).toBe("I'll call the tool now.\n\nThe tool returned 0 runbooks.")
    expect(streamed.join('')).toBe(result.output)
  })

  it('sets the model and effort through advertised ACP config options before prompting', async () => {
    const mock = await createMockAntigravity()

    await expect(executeAntigravity({
      prompt: 'Summarize the incident',
      binaryPath: mock.binaryPath,
      abortController: new AbortController(),
      cwd: mock.cwd,
      model: 'claude-sonnet-5-5',
      traitValues: { effort: 'xhigh' },
    })).resolves.toMatchObject({ output: 'done' })

    const methods = (await readLoggedMessages(mock.logPath)).map((message) => ({
      method: message.method,
      params: getMessageParams(message),
    }))
    const modelIndex = methods.findIndex((message) => message.params?.configId === 'model')
    const effortIndex = methods.findIndex((message) => message.params?.configId === 'thought_level')
    const promptIndex = methods.findIndex((message) => message.method === 'session/prompt')
    expect(methods[modelIndex]?.params).toEqual({ sessionId: 'session-1', configId: 'model', value: 'claude-sonnet-5-5' })
    expect(methods[effortIndex]?.params).toEqual({ sessionId: 'session-1', configId: 'thought_level', value: 'xhigh' })
    expect(modelIndex).toBeLessThan(promptIndex)
    expect(effortIndex).toBeLessThan(promptIndex)
  })

  it('registers BitSentry host tools as a stdio MCP server', async () => {
    const mock = await createMockAntigravity()

    await executeAntigravity({
      prompt: 'List runbooks',
      binaryPath: mock.binaryPath,
      abortController: new AbortController(),
      cwd: mock.cwd,
      mcpEndpoint: {
        url: 'http://127.0.0.1:1/mcp',
        token: 'token',
        contextId: 'context-1',
        bindIdentity: () => () => {},
        command: 'node',
        args: ['host-mcp-shim.js'],
        env: { BITSENTRY_MCP: '1' },
        agentSessionId: 'agent-session-1',
      },
    })

    const sessionNew = (await readLoggedMessages(mock.logPath)).find((message) => message.method === 'session/new')
    expect(getMessageParams(sessionNew ?? {})?.mcpServers).toEqual([
      {
        name: HOST_MCP_SERVER_NAME,
        command: 'node',
        args: ['host-mcp-shim.js'],
        env: [{ name: 'BITSENTRY_MCP', value: '1' }],
      },
    ])
  })

  it('stops before sending the prompt when the model cannot be applied', async () => {
    const mock = await createMockAntigravity({ rejectModelSelection: true })

    await expect(executeAntigravity({
      prompt: 'Summarize the incident',
      binaryPath: mock.binaryPath,
      abortController: new AbortController(),
      cwd: mock.cwd,
      model: 'gemini-4-carbon',
    })).rejects.toThrow(
      'Antigravity could not switch to the model "gemini-4-carbon", so nothing was sent. Pick another Antigravity model and try again.',
    )

    const messages = await readLoggedMessages(mock.logPath)
    expect(messages.some((message) => message.method === 'session/prompt')).toBe(false)
  })

  it('tells a signed-out user to run agy login without starting a sign-in', async () => {
    const mock = await createMockAntigravity({ requireSignIn: true })

    await expect(executeAntigravity({
      prompt: 'Summarize the incident',
      binaryPath: mock.binaryPath,
      abortController: new AbortController(),
      cwd: mock.cwd,
    })).rejects.toThrow('Antigravity is not signed in. Run `agy login` and try again.')

    const messages = await readLoggedMessages(mock.logPath)
    expect(messages.some((message) => message.method === 'authenticate')).toBe(false)
    expect(messages.some((message) => message.method === 'session/prompt')).toBe(false)
  })

  it('cancels a running turn on abort and removes its config folder', async () => {
    const mock = await createMockAntigravity({ holdPrompt: true })
    const abortController = new AbortController()
    const statuses: string[] = []

    const run = executeAntigravity({
      prompt: 'Summarize the incident',
      binaryPath: mock.binaryPath,
      abortController,
      cwd: mock.cwd,
      onDelta: (delta) => {
        if (delta.type === 'text') abortController.abort()
        if (delta.type === 'status' && delta.status !== undefined) statuses.push(delta.status)
      },
    })

    await expect(run).resolves.toMatchObject({ exitCode: -1 })
    expect(statuses).toContain('cancelled')
    const messages = await readLoggedMessages(mock.logPath)
    expect(messages.some((message) => message.method === 'session/cancel')).toBe(true)
    expect(await pathExists(path.dirname(loggedGeminiDir(messages)!))).toBe(false)
  })
})

describe('parseAntigravityAuthStatus', () => {
  it('treats a zero exit as signed in without reading the account output', () => {
    expect(parseAntigravityAuthStatus({ exitCode: 0, stdout: 'Signed in as someone', stderr: '' })).toEqual({
      status: 'authenticated',
    })
  })

  it('reports the signed-out message as unauthenticated', () => {
    expect(parseAntigravityAuthStatus({
      exitCode: 1,
      stdout: '',
      stderr: "Error: not signed in; run 'agy login' to sign in\n",
    })).toEqual({ status: 'unauthenticated' })
  })

  it('reports any other failure as unknown', () => {
    expect(parseAntigravityAuthStatus({ exitCode: 2, stdout: '', stderr: 'network unreachable' })).toEqual({
      status: 'unknown',
    })
  })
})
