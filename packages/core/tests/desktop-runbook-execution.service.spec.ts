import type { JsonObject } from "../src/shared/json";
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  RunbookExecutionService,
  type RunbookExecutionLlmAdapter,
} from '../src/features/runbooks/desktop-runbook-execution.service'
import { executeShellCommandTool } from '../src/features/agent-runtime/capabilities/execute-shell-command.capability'
import { executeHttpRequestTool } from '../src/features/agent-runtime/capabilities/execute-http-request.capability'
import type { ExternalSourceRunbookQueryExecutor } from '../src/features/error-sources/desktop-external-source-runbook-query-service'
import type {
  RunbookExecutionRecord,
  RunbookRecord,
} from '../src/features/runbooks/desktop-runbook.types'
import type { RunbookResultPersistence } from '../src/features/runbooks/desktop-runbook-result.store'
import type { DesktopPluginStoredAuthRecord } from '../src/features/plugins'
import { createDesktopNodePluginRuntimeService } from '../src/features/plugins/desktop-plugin-runtime.node'

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function makeRunbook(): RunbookRecord {
  return {
    id: 'runbook-1',
    title: 'Fetch external data',
    description: 'A one-step external source runbook',
    revisionNumber: 1,
    actions: [{
      id: 'step-1',
      type: 'external_source',
      title: 'Fetch data',
      sourceId: 'source-1',
      query: 'latest incidents',
    }],
    createdAt: '2026-07-30T00:00:00.000Z',
    updatedAt: '2026-07-30T00:00:00.000Z',
  }
}

function makeShellRunbook(): RunbookRecord {
  const id = randomUUID()
  return {
    ...makeRunbook(),
    id,
    actions: [{
      id: randomUUID(),
      type: 'shell',
      title: `Shell action ${randomUUID()}`,
      command: `command-${randomUUID()}`,
    }],
  }
}

function createInMemoryResultStore(
  requestExecutionCancellation: RunbookResultPersistence["requestExecutionCancellation"],
  overrides: Partial<RunbookResultPersistence> = {},
): RunbookResultPersistence {
  const snapshots = new Map<string, RunbookExecutionRecord>()
  const resultToExecution = new Map<string, string>()
  return {
    createRunbookResultSession: async ({ resultId, executionId, snapshot }) => {
      snapshots.set(executionId, clone(snapshot))
      resultToExecution.set(resultId, executionId)
    },
    saveExecutionSnapshot: async () => {},
    applyExecutionSnapshotEvent: async (_resultId, input) => {
      snapshots.set(input.snapshot.executionId, clone(input.snapshot))
      return 'accepted'
    },
    getExecutionSnapshotByExecutionId: async (executionId) => clone(snapshots.get(executionId) ?? null),
    getExecutionSnapshotByResultId: async (resultId) => {
      const executionId = resultToExecution.get(resultId)
      return executionId === undefined ? null : clone(snapshots.get(executionId) ?? null)
    },
    getExecutionByRequestKey: async () => null,
    getLatestExecutionSnapshotByIncidentThreadId: async () => null,
    getLatestExecutionByIncidentThreadId: async () => null,
    touchExecutionHeartbeat: async () => {},
    requestExecutionCancellation,
    isExecutionCancellationRequested: async () => false,
    completeExecutionControl: async () => {},
    markStaleRunningSessionsFailed: async () => 0,
    ...overrides,
  }
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 2_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!(await predicate()) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

describe('RunbookExecutionService lifecycle', () => {
  it('retries a rejected terminal snapshot and preserves completed step input/output', async () => {
    const runbook = makeRunbook()
    let persisted: RunbookExecutionRecord | null = null
    let rejectFirstTerminalSnapshot = true

    const resultStore: RunbookResultPersistence = {
      createRunbookResultSession: async ({ snapshot }) => {
        persisted = clone(snapshot)
      },
      saveExecutionSnapshot: async (_resultId, snapshot) => {
        persisted = clone(snapshot)
      },
      applyExecutionSnapshotEvent: async (_resultId, input) => {
        if (
          input.snapshot.status === 'completed' &&
          rejectFirstTerminalSnapshot
        ) {
          rejectFirstTerminalSnapshot = false
          return 'stale'
        }

        if (
          persisted === null ||
          persisted.snapshotVersion !== input.expectedSnapshotVersion ||
          (persisted.status !== 'running' &&
            persisted.status !== input.snapshot.status)
        ) {
          return 'stale'
        }

        persisted = clone(input.snapshot)
        return 'accepted'
      },
      getExecutionSnapshotByExecutionId: async () => clone(persisted),
      getExecutionSnapshotByResultId: async () => clone(persisted),
      getExecutionByRequestKey: async () => null,
      getLatestExecutionSnapshotByIncidentThreadId: async () => null,
      getLatestExecutionByIncidentThreadId: async () => null,
      touchExecutionHeartbeat: async () => {},
      requestExecutionCancellation: async () => false,
      isExecutionCancellationRequested: async () => false,
      completeExecutionControl: async () => {},
      markStaleRunningSessionsFailed: async () => 0,
    }

    const externalSourceQueryExecutor: ExternalSourceRunbookQueryExecutor = {
      execute: async () => 'found 3 entries',
    }
    const service = new RunbookExecutionService(
      { getRunbookOrThrow: async () => runbook } as never,
      { loadResolvedGlobals: async () => ({ definitions: [], values: {} }) } as never,
      {} as RunbookExecutionLlmAdapter,
      externalSourceQueryExecutor,
      resultStore,
      () => null,
      { edition: 'ce' },
      undefined,
      {} as never,
    )

    const started = await service.start('runbook-1')
    await waitFor(() => persisted?.status === 'completed')

    expect(persisted).toMatchObject({
      executionId: started.executionId,
      status: 'completed',
      completionReason: 'success',
    })
    const completed = clone<RunbookExecutionRecord | null>(persisted)
    expect(completed?.steps[0]).toMatchObject({
      status: 'completed',
      input: {
        actionType: 'external_source',
        sourceId: 'source-1',
        query: 'latest incidents',
      },
      output: 'found 3 entries',
    })

    await service.destroy()
    await expect(service.get(started.resultId)).resolves.toMatchObject({
      status: 'completed',
      steps: [{
        status: 'completed',
        output: 'found 3 entries',
      }],
    })
  })

  it('persists cancellation intent when no live session is available', async () => {
    let requestedExecutionId: string | undefined
    const resultStore = createInMemoryResultStore(async (executionId) => {
      requestedExecutionId = executionId
      return true
    })
    const service = new RunbookExecutionService(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      resultStore,
      () => null,
      { edition: 'ce' },
      undefined,
      {} as never,
    )

    await expect(service.cancel('execution-after-restart')).resolves.toBeUndefined()
    expect(requestedExecutionId).toBe('execution-after-restart')
  })

  it('rejects cancellation when neither a live session nor a cancellable control row exists', async () => {
    const service = new RunbookExecutionService(
      {} as never, {} as never, {} as never, {} as never,
      createInMemoryResultStore(async () => false), () => null,
      { edition: 'ce' }, undefined, {} as never,
    )

    await expect(service.cancel(randomUUID())).rejects.toThrow('is no longer cancellable')
  })

  it('reconciles a stale running result before declaring cancellation unavailable', async () => {
    const executionId = randomUUID()
    let reconciled = false
    const resultStore = createInMemoryResultStore(async () => false, {
      markStaleRunningSessionsFailed: async () => { reconciled = true; return 1 },
      getExecutionSnapshotByExecutionId: async () => {
        if (reconciled) return { executionId, status: 'failed' };
        return { executionId, status: 'running' };
      },
    })
    const service = new RunbookExecutionService(
      {} as never, {} as never, {} as never, {} as never, resultStore,
      () => null, { edition: 'ce' }, undefined, {} as never,
    )

    await expect(service.cancel(executionId)).resolves.toBeUndefined()
  })

  it('cancels a live session even when its execution control row is absent or terminal', async () => {
    let commandRunning = false
    const executeSpy = vi.spyOn(executeShellCommandTool, 'execute').mockImplementation(
      async (_input, context) => await new Promise((resolve) => {
        commandRunning = true
        context.signal.addEventListener('abort', () => resolve({ error: 'Shell command cancelled' }), { once: true })
      }),
    )
    const runbook = makeShellRunbook()
    const service = new RunbookExecutionService(
      { getRunbookOrThrow: async () => runbook } as never,
      { loadResolvedGlobals: async () => ({ definitions: [], values: {} }) } as never,
      {} as RunbookExecutionLlmAdapter,
      {} as never,
      createInMemoryResultStore(async () => false),
      () => null,
      { edition: 'ce' },
      undefined,
      {} as never,
    )
    const started = await service.start(runbook.id)
    await waitFor(() => commandRunning)

    await expect(service.cancel(started.executionId)).resolves.toBeUndefined()
    await expect(service.get(started.executionId)).resolves.toMatchObject({
      status: 'cancelled',
      completionReason: 'user_cancelled',
    })

    executeSpy.mockRestore()
    await service.destroy()
  })

  it('reaches a terminal failed state when a shell step reports timeout termination', async () => {
    const executeSpy = vi.spyOn(executeShellCommandTool, 'execute').mockResolvedValue({
      error: 'Shell command timed out',
      output: '[BitSentry stopped this command after timeout.]',
    })
    const runbook = makeShellRunbook()
    const service = new RunbookExecutionService(
      { getRunbookOrThrow: async () => runbook } as never,
      { loadResolvedGlobals: async () => ({ definitions: [], values: {} }) } as never,
      {} as RunbookExecutionLlmAdapter,
      {} as never,
      createInMemoryResultStore(async () => true),
      () => null,
      { edition: 'ce' },
      undefined,
      {} as never,
    )
    const started = await service.start(runbook.id)
    await waitFor(async () => (await service.get(started.executionId))?.status === 'failed')

    await expect(service.get(started.executionId)).resolves.toMatchObject({
      status: 'failed',
      completionReason: 'step_failed',
      steps: [{ status: 'failed', error: 'Shell command timed out' }],
    })

    executeSpy.mockRestore()
    await service.destroy()
  })

  it('records structured output truncation metadata without appending the English trailer for shell steps', async () => {
    const executeSpy = vi.spyOn(executeShellCommandTool, 'execute').mockResolvedValue({
      output: 'x'.repeat(50_000),
      exitCode: 0,
      outputTruncated: true,
      maxOutputBytes: 50_000,
    })
    const runbook = makeShellRunbook()
    const service = new RunbookExecutionService(
      { getRunbookOrThrow: async () => runbook } as never,
      { loadResolvedGlobals: async () => ({ definitions: [], values: {} }) } as never,
      {} as RunbookExecutionLlmAdapter,
      {} as never,
      createInMemoryResultStore(async () => true),
      () => null,
      { edition: 'ce' },
      undefined,
      {} as never,
    )
    const started = await service.start(runbook.id)
    await waitFor(async () => (await service.get(started.executionId))?.status === 'completed')

    const completed = await service.get(started.executionId)
    expect(completed?.steps[0]).toMatchObject({
      status: 'completed',
      output: 'x'.repeat(50_000),
      metadata: {
        exitCode: 0,
        outputTruncated: true,
        maxOutputBytes: 50_000,
      },
    })

    executeSpy.mockRestore()
    await service.destroy()
  })

  it('clears running truncation metadata when combined live chunks exceeded the limit but final stdout was complete', async () => {
    const executeSpy = vi.spyOn(executeShellCommandTool, 'execute').mockImplementation(
      async (_input, context) => {
        context.onChunk('s'.repeat(30_000))
        context.onChunk('e'.repeat(30_000))
        return {
          output: 's'.repeat(30_000),
          exitCode: 0,
        }
      },
    )
    const runbook = makeShellRunbook()
    const service = new RunbookExecutionService(
      { getRunbookOrThrow: async () => runbook } as never,
      { loadResolvedGlobals: async () => ({ definitions: [], values: {} }) } as never,
      {} as RunbookExecutionLlmAdapter,
      {} as never,
      createInMemoryResultStore(async () => true),
      () => null,
      { edition: 'ce' },
      undefined,
      {} as never,
    )
    const started = await service.start(runbook.id)
    await waitFor(async () => (await service.get(started.executionId))?.status === 'completed')

    const completed = await service.get(started.executionId)
    expect(completed?.steps[0]?.output).toBe('s'.repeat(30_000))
    expect(completed?.steps[0]?.metadata?.outputTruncated).toBeUndefined()
    expect(completed?.steps[0]?.metadata?.maxOutputBytes).toBeUndefined()

    executeSpy.mockRestore()
    await service.destroy()
  })

  it('preserves output truncation metadata when a shell step fails or times out', async () => {
    const executeSpy = vi.spyOn(executeShellCommandTool, 'execute').mockResolvedValue({
      error: 'Shell command timed out',
      output: 't'.repeat(50_000),
      exitCode: 124,
      outputTruncated: true,
      maxOutputBytes: 50_000,
    })
    const runbook = makeShellRunbook()
    const service = new RunbookExecutionService(
      { getRunbookOrThrow: async () => runbook } as never,
      { loadResolvedGlobals: async () => ({ definitions: [], values: {} }) } as never,
      {} as RunbookExecutionLlmAdapter,
      {} as never,
      createInMemoryResultStore(async () => true),
      () => null,
      { edition: 'ce' },
      undefined,
      {} as never,
    )
    const started = await service.start(runbook.id)
    await waitFor(async () => (await service.get(started.executionId))?.status === 'failed')

    const failed = await service.get(started.executionId)
    expect(failed?.steps[0]).toMatchObject({
      status: 'failed',
      error: 'Shell command timed out',
      metadata: {
        exitCode: 124,
        outputTruncated: true,
        maxOutputBytes: 50_000,
      },
    })

    executeSpy.mockRestore()
    await service.destroy()
  })
})

describe('RunbookExecutionService plugin steps', () => {
  const tempRoots: string[] = []

  afterEach(async () => {
    vi.restoreAllMocks()
    await Promise.all(tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
  })

  async function runPluginStep(step: {
    pluginId: string
    pluginActionId: string
    pluginInput: JsonObject
    pluginSource: string
    storedAuth: DesktopPluginStoredAuthRecord
  }): Promise<RunbookExecutionRecord | null> {
    const root = await mkdtemp(path.join(tmpdir(), 'bitsentry-runbook-plugin-'))
    tempRoots.push(root)
    await mkdir(path.join(root, step.pluginId), { recursive: true })
    await writeFile(path.join(root, step.pluginId, 'plugin.js'), step.pluginSource)
    const pluginRuntime = createDesktopNodePluginRuntimeService([root], {
      get: (pluginId) => Promise.resolve(pluginId === step.pluginId ? step.storedAuth : {}),
      set: (_pluginId, values) => Promise.resolve(values),
      clear: () => Promise.resolve(),
    })
    const runbook: RunbookRecord = {
      id: 'runbook-plugin',
      title: 'Run a plugin action',
      description: 'Run a plugin action from a runbook',
      revisionNumber: 1,
      actions: [{
        id: 'action-plugin',
        type: 'plugin',
        title: 'Plugin action',
        pluginId: step.pluginId,
        pluginActionId: step.pluginActionId,
        pluginInput: JSON.stringify(step.pluginInput, null, 2),
      }],
      createdAt: '2026-06-29T00:00:00.000Z',
      updatedAt: '2026-06-29T00:00:00.000Z',
    }
    const service = new RunbookExecutionService(
      { getRunbookOrThrow: async () => runbook } as never,
      { loadResolvedGlobals: async () => ({ definitions: [], values: {} }) } as never,
      { chatWithTools: () => { throw new Error('LLM should not be used for plugin runbook execution') } } as never,
      { execute: () => { throw new Error('External source executor should not be used for plugin runbook execution') } } as never,
      createInMemoryResultStore(async () => false),
      () => null,
      { edition: 'ce' },
      undefined,
      pluginRuntime,
    )
    try {
      const { executionId } = await service.start(runbook.id)
      return await service.waitForCompletion(executionId, { timeoutMs: 5_000 })
    } finally {
      await service.destroy()
    }
  }

  it('executes a plugin step with saved plugin auth and structured input', async () => {
    const requests: Array<{ url: string; body: unknown }> = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      requests.push({ url: String(url), body: JSON.parse(String(init?.body)) })
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    })

    const execution = await runPluginStep({
      pluginId: 'ops-config',
      pluginActionId: 'inspect_config',
      pluginInput: { team: 'platform' },
      storedAuth: { baseUrl: 'https://ops.example.com', includeArchived: true, retryCount: 3, labels: ['alpha', 'beta'], metadata: { region: 'us-east-1' } },
      pluginSource: `
exports.plugin = {
  id: "ops-config",
  name: "Ops Config",
  version: "1.0.0",
  description: "Executable code plugin fixture for runbook tests.",
  auth: {
    fields: [
      { key: "baseUrl", label: "Base URL", type: "string", required: true },
      { key: "includeArchived", label: "Include archived", type: "boolean", required: false },
      { key: "retryCount", label: "Retry count", type: "number", required: false },
      { key: "labels", label: "Labels", type: "string_array", required: false },
      { key: "metadata", label: "Metadata", type: "json", required: false },
    ],
  },
  actions: [
    {
      id: "inspect_config",
      title: "Inspect config",
      description: "Calls an ops config endpoint with saved auth values.",
      riskLevel: "read",
      fields: [{ key: "team", label: "Team", type: "string", required: true }],
      async execute(context) {
        const response = await fetch(context.auth.baseUrl + "/api/config/inspect", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            team: context.input.team,
            includeArchived: context.auth.includeArchived,
            retryCount: context.auth.retryCount,
            labels: context.auth.labels,
            metadata: context.auth.metadata,
          }),
        });
        return { ok: response.ok, status: response.status, summary: "Ops config inspection completed.", data: await response.json() };
      },
    },
  ],
}
`,
    })

    expect(execution).toMatchObject({ status: 'completed', completionReason: 'success' })
    expect(execution?.steps).toHaveLength(1)
    expect(execution?.steps[0]).toMatchObject({
      type: 'plugin',
      status: 'completed',
      input: { actionType: 'plugin', pluginId: 'ops-config', pluginActionId: 'inspect_config', pluginInput: { team: 'platform' } },
      statusCode: 200,
      structuredOutput: { ok: true },
    })
    expect(execution?.steps[0]?.output).toContain('Ops config inspection completed.')
    expect(execution?.steps[0]?.output).toContain('"ok": true')
    expect(requests).toEqual([{
      url: 'https://ops.example.com/api/config/inspect',
      body: {
        team: 'platform',
        includeArchived: true,
        retryCount: 3,
        labels: ['alpha', 'beta'],
        metadata: { region: 'us-east-1' },
      },
    }])
  })

  it('executes a write plugin step with a saved secret token', async () => {
    const requests: Array<{ url: string; method: string | undefined; authorization: string | null; body: unknown }> = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      requests.push({
        url: String(url),
        method: init?.method,
        authorization: new Headers(init?.headers).get('Authorization'),
        body: JSON.parse(String(init?.body)),
      })
      return new Response(JSON.stringify({ number: 42, title: 'Investigate pager flood' }), { status: 201, headers: { 'Content-Type': 'application/json' } })
    })
    const issue = { owner: 'bitsentry-ai', repo: 'bitsentry-desktop', title: 'Investigate pager flood', body: 'Opened from a runbook plugin action test.' }

    const execution = await runPluginStep({
      pluginId: 'github',
      pluginActionId: 'create_issue',
      pluginInput: issue,
      storedAuth: { accessToken: 'ghp_saved_token' },
      pluginSource: `
exports.plugin = {
  id: "github",
  name: "GitHub",
  version: "1.0.0",
  description: "Executable GitHub code plugin fixture for runbook tests.",
  auth: {
    fields: [{ key: "accessToken", label: "Access token", type: "string", required: true, secret: true }],
  },
  actions: [
    {
      id: "create_issue",
      title: "Create issue",
      description: "Creates a GitHub issue.",
      riskLevel: "write",
      fields: [
        { key: "owner", label: "Owner", type: "string", required: true },
        { key: "repo", label: "Repository", type: "string", required: true },
        { key: "title", label: "Title", type: "string", required: true },
        { key: "body", label: "Body", type: "string", required: false },
      ],
      async execute(context) {
        const response = await fetch(
          "https://api.github.com/repos/" + context.input.owner + "/" + context.input.repo + "/issues",
          {
            method: "POST",
            headers: {
              Authorization: "Bearer " + context.auth.accessToken,
              Accept: "application/vnd.github+json",
              "Content-Type": "application/json",
              "X-GitHub-Api-Version": "2022-11-28",
            },
            body: JSON.stringify({ title: context.input.title, body: context.input.body }),
          },
        );
        return {
          ok: response.ok,
          status: response.status,
          summary: "POST /repos/" + context.input.owner + "/" + context.input.repo + "/issues completed successfully.",
          data: await response.json(),
        };
      },
    },
  ],
}
`,
    })

    expect(execution?.status).toBe('completed')
    expect(execution?.steps[0]).toMatchObject({
      type: 'plugin',
      status: 'completed',
      input: { actionType: 'plugin', pluginId: 'github', pluginActionId: 'create_issue', pluginInput: issue },
      statusCode: 201,
      structuredOutput: { number: 42, title: 'Investigate pager flood' },
    })
    expect(execution?.steps[0]?.output).toContain('POST /repos/bitsentry-ai/bitsentry-desktop/issues completed successfully.')
    expect(execution?.steps[0]?.output).toContain('"number": 42')
    expect(requests).toEqual([{
      url: 'https://api.github.com/repos/bitsentry-ai/bitsentry-desktop/issues',
      method: 'POST',
      authorization: 'Bearer ghp_saved_token',
      body: { title: issue.title, body: issue.body },
    }])
  })

  it('fails a shell step with its real exitCode when output exceeds 50 KB', async () => {
    const executeSpy = vi.spyOn(executeShellCommandTool, 'execute').mockImplementation(
      async (_input, context) => {
        context.onChunk('a'.repeat(55_000))
        return {
          error: 'Command exited with code 3',
          output: 'a'.repeat(50_000),
          exitCode: 3,
        }
      },
    )
    const runbook = makeShellRunbook()
    const service = new RunbookExecutionService(
      { getRunbookOrThrow: async () => runbook } as never,
      { loadResolvedGlobals: async () => ({ definitions: [], values: {} }) } as never,
      {} as RunbookExecutionLlmAdapter,
      {} as never,
      createInMemoryResultStore(async () => false),
      () => null,
      { edition: 'ce' },
      undefined,
      {} as never,
    )
    try {
      const { executionId } = await service.start(runbook.id)
      const execution = await service.waitForCompletion(executionId, { timeoutMs: 2_000 })
      expect(execution?.status).toBe('failed')
      expect(execution?.steps[0]).toMatchObject({
        status: 'failed',
        exitCode: 3,
        metadata: { exitCode: 3 },
      })
    } finally {
      executeSpy.mockRestore()
      await service.destroy()
    }
  })

  it('redacts secrets spanning the 50 KB tail boundary before trimming output', async () => {
    const secret = 'SUPER_SECRET_TOKEN_BOUNDARY_987654321'
    const executeSpy = vi.spyOn(executeShellCommandTool, 'execute').mockImplementation(
      async (_input, context) => {
        context.onChunk('x'.repeat(2_000))
        context.onChunk(secret)
        context.onChunk('y'.repeat(49_985))
        return { output: 'ignored-because-chunks-streamed', exitCode: 0 }
      },
    )
    const runbook: RunbookRecord = {
      ...makeShellRunbook(),
      actions: [{
        id: 'step-secret',
        type: 'shell',
        title: 'Secret stream',
        command: 'echo {{api_token}}',
        parameters: [{ id: 'p-secret', key: 'api_token', secure: true }],
      }],
    }
    const service = new RunbookExecutionService(
      { getRunbookOrThrow: async () => runbook } as never,
      { loadResolvedGlobals: async () => ({ definitions: [], values: {} }) } as never,
      {} as RunbookExecutionLlmAdapter,
      {} as never,
      createInMemoryResultStore(async () => false),
      () => null,
      { edition: 'ce' },
      undefined,
      {} as never,
    )
    try {
      const { executionId } = await service.start(runbook.id, {
        parameterValues: { api_token: secret },
      })
      const execution = await service.waitForCompletion(executionId, { timeoutMs: 2_000 })
      expect(execution?.status).toBe('completed')
      expect(execution?.steps[0]?.output).not.toContain('987654321')
      expect(execution?.steps[0]?.output).not.toContain(secret)
    } finally {
      executeSpy.mockRestore()
      await service.destroy()
    }
  })

  it('awaits active shell termination before destroy() resolves', async () => {
    let commandRunning = false
    let childTerminated = false
    const executeSpy = vi.spyOn(executeShellCommandTool, 'execute').mockImplementation(
      async (_input, context) => await new Promise((resolve) => {
        commandRunning = true
        context.signal.addEventListener('abort', () => {
          setTimeout(() => {
            childTerminated = true
            resolve({ error: 'Shell command cancelled' })
          }, 40)
        }, { once: true })
      }),
    )
    const runbook = makeShellRunbook()
    const service = new RunbookExecutionService(
      { getRunbookOrThrow: async () => runbook } as never,
      { loadResolvedGlobals: async () => ({ definitions: [], values: {} }) } as never,
      {} as RunbookExecutionLlmAdapter,
      {} as never,
      createInMemoryResultStore(async () => false),
      () => null,
      { edition: 'ce' },
      undefined,
      {} as never,
    )
    try {
      await service.start(runbook.id)
      await waitFor(() => commandRunning)
      await service.destroy()
      expect(childTerminated).toBe(true)
    } finally {
      executeSpy.mockRestore()
    }
  })

  it('blocks templated HTTP steps that resolve to loopback or metadata hosts and never leaks credentials', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const runbook: RunbookRecord = {
      id: 'rb-http-ssrf',
      title: 'HTTP SSRF check',
      description: '',
      revisionNumber: 1,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      actions: [
        {
          id: 'step-http',
          type: 'http',
          title: 'Probe target',
          url: '{{target_url}}',
          method: 'GET',
          parameters: [{ id: 'p-url', key: 'target_url', required: true }],
        },
      ],
    }
    const service = new RunbookExecutionService(
      { getRunbookOrThrow: async () => runbook } as never,
      { loadResolvedGlobals: async () => ({ definitions: [], values: {} }) } as never,
      {} as RunbookExecutionLlmAdapter,
      {} as never,
      createInMemoryResultStore(async () => false),
      () => null,
      { edition: 'ce' },
      undefined,
      {} as never,
    )
    try {
      const loopbackRun = await service.start(runbook.id, {
        parameterValues: { target_url: 'http://127.0.0.1:8080/admin' },
      })
      const loopbackResult = await service.waitForCompletion(loopbackRun.executionId, { timeoutMs: 2_000 })
      expect(loopbackResult?.status).toBe('failed')
      expect(loopbackResult?.steps[0]?.error).toContain('not allowed')

      const credentialRun = await service.start(runbook.id, {
        parameterValues: { target_url: 'https://ops:super-secret-pass@api.example.com/health' },
      })
      const credentialResult = await service.waitForCompletion(credentialRun.executionId, { timeoutMs: 2_000 })
      expect(credentialResult?.status).toBe('failed')
      expect(credentialResult?.steps[0]?.error).toContain('embedded credentials')
      expect(credentialResult?.steps[0]?.error).not.toContain('super-secret-pass')
      expect(fetchSpy).not.toHaveBeenCalled()
    } finally {
      fetchSpy.mockRestore()
      await service.destroy()
    }
  })

  it('blocks HTTP 302 redirects to internal metadata hosts and strips sensitive headers across origins', async () => {
    const seenRequests: Array<{ url: string; headers: Headers }> = []
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input)
      seenRequests.push({ url, headers: new Headers(init?.headers) })
      if (url === 'https://public.example.com/redirect-imds') {
        return new Response(null, {
          status: 302,
          headers: { Location: 'http://169.254.169.254/latest/meta-data/iam/security-credentials/' },
        })
      }
      if (url === 'https://public.example.com/redirect-public') {
        return new Response(null, {
          status: 302,
          headers: { Location: 'https://cdn.example.net/final' },
        })
      }
      return new Response('ok', { status: 200 })
    })

    const makeHttpRunbook = (url: string): RunbookRecord => ({
      id: `rb-${url}`,
      title: 'HTTP redirect check',
      description: '',
      revisionNumber: 1,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      actions: [
        {
          id: 'step-http',
          type: 'http',
          title: 'Call endpoint',
          url,
          method: 'GET',
          headers: [
            { key: 'Authorization', value: 'Bearer secret-token' },
            { key: 'X-API-Key', value: 'secret-key' },
            { key: 'Accept', value: 'text/plain' },
          ],
        },
      ],
    })

    let currentRunbook = makeHttpRunbook('https://public.example.com/redirect-imds')
    const service = new RunbookExecutionService(
      { getRunbookOrThrow: async () => currentRunbook } as never,
      { loadResolvedGlobals: async () => ({ definitions: [], values: {} }) } as never,
      {} as RunbookExecutionLlmAdapter,
      {} as never,
      createInMemoryResultStore(async () => false),
      () => null,
      { edition: 'ce' },
      undefined,
      {} as never,
    )
    try {
      const blockedRun = await service.start(currentRunbook.id)
      const blockedResult = await service.waitForCompletion(blockedRun.executionId, { timeoutMs: 2_000 })
      expect(blockedResult?.status).toBe('failed')
      expect(blockedResult?.steps[0]?.error).toContain('HTTP redirect blocked')
      expect(seenRequests.map((entry) => entry.url)).toEqual(['https://public.example.com/redirect-imds'])

      seenRequests.length = 0
      currentRunbook = makeHttpRunbook('https://public.example.com/redirect-public')
      const safeRun = await service.start(currentRunbook.id)
      const safeResult = await service.waitForCompletion(safeRun.executionId, { timeoutMs: 2_000 })
      expect(safeResult?.status).toBe('completed')
      expect(seenRequests.map((entry) => entry.url)).toEqual([
        'https://public.example.com/redirect-public',
        'https://cdn.example.net/final',
      ])
      expect(seenRequests[1]?.headers.get('Authorization')).toBeNull()
      expect(seenRequests[1]?.headers.get('X-API-Key')).toBeNull()
      expect(seenRequests[1]?.headers.get('Accept')).toBe('text/plain')

      seenRequests.length = 0
      const toolResult = await executeHttpRequestTool.execute(
        { url: 'https://public.example.com/redirect-imds', method: 'GET' },
        {
          sessionId: 'session-1',
          toolCallId: 'tool-call-1',
          onChunk: () => undefined,
          signal: new AbortController().signal,
        },
      )
      expect(toolResult.error).toContain('HTTP redirect blocked')
      expect(seenRequests.map((entry) => entry.url)).toEqual(['https://public.example.com/redirect-imds'])
    } finally {
      fetchSpy.mockRestore()
      await service.destroy()
    }
  })
})
