import type { JsonObject } from "../src/shared/json";
import { describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'crypto'
import {
  executeHostTool,
  getHostTool,
  type HostToolContext,
} from '../src/features/agent-runtime'
import { approveRunbookAuthoringProposal } from '../src/features/runbooks'
import type { DesktopPluginDescriptor } from '../src/features/plugins'
import type {
  RunbookExecutionRecord,
  RunbookRecord,
} from '../src/features/runbooks/desktop-runbook.types'

function makeRunbook(overrides: Partial<RunbookRecord> = {}): RunbookRecord {
  return {
    id: 'rb-sentry',
    title: 'Investigate Sentry',
    description: 'Investigate recent Sentry alerts.',
    revisionNumber: 3,
    createdAt: '2026-07-31T00:00:00.000Z',
    updatedAt: '2026-07-31T00:00:00.000Z',
    actions: [],
    ...overrides,
  }
}

function makeExecution(overrides: Partial<RunbookExecutionRecord> = {}): RunbookExecutionRecord {
  return {
    executionId: '11111111-1111-4111-8111-111111111111',
    runbookId: 'rb-sentry',
    runbookTitle: 'Investigate Sentry',
    status: 'running',
    startedAt: '2026-07-31T00:00:00.000Z',
    source: 'agent',
    steps: [],
    ...overrides,
  }
}

function createContext(enabledApiProviders?: string): HostToolContext {
  return {
    gateway: {
      listExecutable: vi.fn(),
      getRunbookContext: vi.fn(),
      start: vi.fn(),
      get: vi.fn(),
      getLatestForIncidentThread: vi.fn(),
      waitForCompletion: vi.fn(),
      subscribe: vi.fn(),
      cancel: vi.fn(),
    },
    session: { id: 'session-1' },
    enabledApiProviders,
  }
}

describe('host tools', () => {
  it('returns only credential-free integration connection data to the model', async () => {
    const context = createContext()
    context.integrationConnections = {
      list: async () => [
        {
          id: '11111111-1111-4111-8111-111111111111',
          name: 'Production',
          pluginId: 'itop',
          enabled: true,
          target: 'https://production.itop.example/',
          authMode: 'token',
          availability: 'configured',
          actions: [],
        },
        {
          id: '22222222-2222-4222-8222-222222222222',
          name: 'Staging',
          pluginId: 'itop',
          enabled: true,
          target: 'https://staging.itop.example/',
          authMode: 'username_password',
          availability: 'configured',
          actions: [],
        },
      ],
    }

    const result = await executeHostTool(context, 'list_integration_connections', {})

    expect(result?.error).toBeUndefined()
    expect(result?.output).toContain('https://production.itop.example/')
    expect(result?.output).toContain('https://staging.itop.example/')
    expect(result?.output).not.toContain('production-secret')
    expect(result?.output).not.toContain('staging-password')
  })

  it('tells the agent which linked tickets are past their response deadlines', async () => {
    const context = createContext()
    const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString()
    const ticket = {
      threadId: 'thread', connectionId: '11111111-1111-4111-8111-111111111111', connectionName: 'Production', resourceType: 'ticket', externalId: '7',
      url: 'https://production.itop.example/pages/UI.php?id=7', title: 'VPN down', observedAt: minutesAgo(1),
      state: { ref: 'R-7', status: 'new', deadlines: { priority: '1', l1: { target: 10, startedAt: minutesAgo(30), dueAt: minutesAgo(20), metAt: null, met: false }, l2: { target: 15, startedAt: null, dueAt: null, metAt: null, met: false } } },
    }
    const document = { ...ticket, resourceType: 'document', externalId: 'doc', title: 'Runbook', state: { updatedAt: minutesAgo(60) } }
    context.integrationConnections = { list: async () => [], listResources: async () => [ticket, document] }

    const result = await executeHostTool(context, 'list_thread_resources', {})

    expect(JSON.parse(result?.output ?? '[]')).toMatchObject([
      { externalId: '7', deadlineStatus: { priority: '1', l1: { kind: 'overdue', targetMinutes: 10, minutesOverdue: 20 }, l2: { kind: 'not_started' } } },
      { externalId: 'doc' },
    ])
    expect(JSON.parse(result?.output ?? '[]')[1]).not.toHaveProperty('deadlineStatus')
  })

  it('gives the agent the target in minutes and no on-time verdict for a deadline met without a recorded time', async () => {
    const context = createContext()
    const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString()
    const ticket = {
      threadId: 'thread', connectionId: '11111111-1111-4111-8111-111111111111', connectionName: 'Production', resourceType: 'ticket', externalId: '33',
      url: 'https://production.itop.example/pages/UI.php?id=33', title: 'Printer offline', observedAt: minutesAgo(1),
      state: { ref: 'R-33', status: 'resolved', deadlines: { priority: '2', l1: { target: 15, startedAt: minutesAgo(30), dueAt: minutesAgo(15), metAt: minutesAgo(20), met: true }, l2: { target: 2, startedAt: minutesAgo(20), dueAt: minutesAgo(18), metAt: null, met: true } } },
    }
    context.integrationConnections = { list: async () => [], listResources: async () => [ticket] }

    const result = await executeHostTool(context, 'list_thread_resources', {})

    expect(JSON.parse(result?.output ?? '[]')[0].deadlineStatus.l2).toEqual({ kind: 'met', targetMinutes: 2, dueAt: ticket.state.deadlines.l2.dueAt, metAt: null, late: null })
  })

  it('links conversational runbook proposals into persisted artifact versions', async () => {
    const context = createContext()
    const saveRunbookAuthoringProposal = vi.fn().mockResolvedValue(undefined)
    context.saveRunbookAuthoringProposal = saveRunbookAuthoringProposal

    await executeHostTool(context, 'propose_runbook_create', {
      prompt: 'Create a health check runbook.',
      draftRunbook: {
        title: 'Health check',
        description: 'Check the API.',
        actions: [{
          id: 'health',
          type: 'http',
          title: 'Check health',
          url: 'https://example.test/health',
          method: 'GET',
        }],
      },
    })
    const first = context.session.runbookAuthoringProposals?.[0]
    expect(first).toMatchObject({ artifactVersion: 1 })

    const result = await executeHostTool(context, 'propose_runbook_create', {
      parentProposalId: first?.id,
      prompt: 'Also check readiness.',
      draftRunbook: {
        title: 'Health and readiness check',
        description: 'Check the API health and readiness endpoints.',
        actions: [{
          id: 'ready',
          type: 'http',
          title: 'Check readiness',
          url: 'https://example.test/ready',
          method: 'GET',
        }],
      },
    })
    const second = context.session.runbookAuthoringProposals?.[1]

    expect(result?.error).toBeUndefined()
    const summary = JSON.parse(result?.output ?? '') as {
      artifactVersion: number
      supportsOperationApproval: boolean
      proposedRunbook: JsonObject
      operationDiffs: Array<JsonObject>
    }
    expect(summary.artifactVersion).toBe(2)
    expect(summary.supportsOperationApproval).toBe(false)
    expect(summary.operationDiffs).toEqual(expect.arrayContaining([
      expect.objectContaining({
        operationId: 'delete-action-health',
        type: 'delete_action',
        rationale: 'Warning: action "Check health" was removed from the parent draft.',
        before: expect.objectContaining({ id: 'health' }),
        after: null,
      }),
    ]))
    expect(summary.proposedRunbook).not.toHaveProperty('revisionNumber')
    expect(second).toMatchObject({
      artifactId: first?.artifactId,
      artifactVersion: 2,
      parentProposalId: first?.id,
    })
    expect(saveRunbookAuthoringProposal).toHaveBeenCalledTimes(2)
  })

  it('summarizes the latest artifact version, status, and actions through v5', async () => {
    const context = createContext()
    const saveRunbookAuthoringProposal = vi.fn().mockResolvedValue(undefined)
    context.saveRunbookAuthoringProposal = saveRunbookAuthoringProposal
    let parentProposalId: string | undefined
    type ProposalSummary = {
      artifactVersion?: number
      status?: string
      proposedRunbook?: JsonObject
      nextStep?: string
    }
    let latestSummary: ProposalSummary | undefined

    for (let version = 1; version <= 5; version += 1) {
      const finalActions = [
        {
          id: 'check-disk',
          type: 'shell',
          title: 'Check disk usage',
          command: 'df -h',
        },
        {
          id: 'check-mounted-filesystems',
          type: 'shell',
          title: 'Check mounted filesystems',
          command: 'findmnt -r',
        },
      ]
      const earlierActions = [{
        id: `check-disk-${version}`,
        type: 'shell',
        title: `Check disk usage v${version}`,
        command: 'df -h',
      }]
      const actions = version === 5 ? finalActions : earlierActions
      const result = await executeHostTool(context, 'propose_runbook_create', {
        ...(parentProposalId === undefined ? {} : { parentProposalId }),
        prompt: `Create artifact version ${version}.`,
        draftRunbook: {
          title: 'Disk usage investigation',
          description: 'Inspect disk usage without changing system state.',
          actions,
        },
      })

      expect(result?.error).toBeUndefined()
      latestSummary = JSON.parse(result?.output ?? '') as ProposalSummary
      parentProposalId = context.session.runbookAuthoringProposals?.at(-1)?.id
    }

    expect(latestSummary).toMatchObject({
      artifactVersion: 5,
      status: 'pending_approval',
      proposedRunbook: {
        actionCount: 2,
        actions: [
          { id: 'check-disk', type: 'shell', title: 'Check disk usage' },
          { id: 'check-mounted-filesystems', type: 'shell', title: 'Check mounted filesystems' },
        ],
      },
    })
    expect(latestSummary?.proposedRunbook).not.toHaveProperty('revisionNumber')
    expect(latestSummary?.nextStep).toContain('Report artifactVersion as the version.')
    expect(latestSummary?.nextStep).toContain('Do not report revisionNumber; it is the saved runbook revision.')
    expect(context.session.runbookAuthoringProposals).toHaveLength(5)
    expect(saveRunbookAuthoringProposal).toHaveBeenCalledTimes(5)
  })

  it('continues a pending create artifact when revising with only its proposal id', async () => {
    const context = createContext()
    context.listAuthorableRunbooks = vi.fn().mockResolvedValue([])

    const firstResult = await executeHostTool(context, 'propose_runbook_create', {
      prompt: 'Create a health check runbook.',
      draftRunbook: {
        title: 'Health check',
        description: 'Check the API without making changes.',
        actions: [{
          id: 'health',
          type: 'http',
          title: 'Check health',
          url: 'https://example.test/health',
          method: 'GET',
        }],
      },
    })
    const first = context.session.runbookAuthoringProposals?.[0]
    expect(firstResult?.error).toBeUndefined()
    expect(first).toMatchObject({ kind: 'create_new_runbook', artifactVersion: 1 })

    const result = await executeHostTool(context, 'propose_runbook_edit', {
      parentProposalId: first?.id,
      prompt: 'Also check readiness.',
      operations: [{
        id: 'op-readiness',
        type: 'add_action',
        rationale: 'Check readiness before investigating the service.',
        action: {
          id: 'readiness',
          type: 'http',
          title: 'Check readiness',
          url: 'https://example.test/ready',
          method: 'GET',
        },
      }],
    })
    const second = context.session.runbookAuthoringProposals?.[1]

    expect(result?.error).toBeUndefined()
    expect(second).toMatchObject({
      kind: 'create_new_runbook',
      artifactId: first?.artifactId,
      artifactVersion: 2,
      parentProposalId: first?.id,
      proposedRunbook: {
        actions: expect.arrayContaining([
          expect.objectContaining({ id: 'health' }),
          expect.objectContaining({ id: 'readiness' }),
        ]),
      },
    })
  })

  it.each([
    { activeRunbookId: 'rb-saved', parentReference: 'proposal' },
    { activeRunbookId: undefined, parentReference: 'proposal' },
    { activeRunbookId: 'rb-previous-analysis', parentReference: 'proposal' },
    { activeRunbookId: undefined, parentReference: 'saved-runbook' },
  ])('starts a fresh edit after approval and chains later edits (%j)', async ({ activeRunbookId, parentReference }) => {
    const runbook = makeRunbook({
      id: 'rb-saved',
      revisionNumber: 1,
      actions: [{
        id: 'health',
        type: 'http',
        title: 'Check health',
        url: 'https://example.test/health',
        method: 'GET',
      }],
    })
    const context = createContext()
    context.session.runbookId = activeRunbookId
    context.listAuthorableRunbooks = vi.fn().mockResolvedValue([runbook])

    await executeHostTool(context, 'propose_runbook_create', {
      prompt: 'Create a health check runbook.',
      draftRunbook: {
        title: 'Health check',
        description: 'Check the API.',
        actions: runbook.actions,
      },
    })
    const createProposal = context.session.runbookAuthoringProposals?.[0]
    if (createProposal === undefined) throw new Error('Expected create proposal')
    const approvedCreate = approveRunbookAuthoringProposal({ proposal: createProposal }).proposal
    context.session.runbookAuthoringProposals = [approvedCreate]
    expect(approvedCreate.proposedRunbook.id).not.toBe(runbook.id)

    const firstEditResult = await executeHostTool(context, 'propose_runbook_edit', {
      runbookId: runbook.id,
      parentProposalId: parentReference === 'proposal' ? approvedCreate.id : runbook.id,
      prompt: 'Clarify the health check description.',
      operations: [{
        id: 'op-description',
        type: 'update_metadata',
        rationale: 'Explain what the health check verifies.',
        metadata: { description: 'Check the API health endpoint.' },
      }],
    })
    expect(firstEditResult?.error).toBeUndefined()
    const firstEditSummary = JSON.parse(firstEditResult?.output ?? '') as JsonObject
    expect(firstEditSummary).toMatchObject({
      kind: 'edit_existing_runbook',
      artifactVersion: 1,
      targetRunbookId: runbook.id,
    })
    expect(firstEditSummary.artifactId).not.toBe(approvedCreate.artifactId)
    expect(firstEditSummary).not.toHaveProperty('parentProposalId')

    const firstEdit = context.session.runbookAuthoringProposals?.at(-1)
    if (firstEdit === undefined) throw new Error('Expected first edit proposal')
    const secondEditResult = await executeHostTool(context, 'propose_runbook_edit', {
      runbookId: runbook.id,
      parentProposalId: firstEdit.id,
      prompt: 'Use a clearer runbook title.',
      operations: [{
        id: 'op-title',
        type: 'update_metadata',
        rationale: 'Make the runbook title more descriptive.',
        metadata: { title: 'Check API health' },
      }],
    })
    expect(secondEditResult?.error).toBeUndefined()
    expect(JSON.parse(secondEditResult?.output ?? '')).toMatchObject({
      kind: 'edit_existing_runbook',
      artifactId: firstEdit.artifactId,
      artifactVersion: 2,
      parentProposalId: firstEdit.id,
      targetRunbookId: runbook.id,
    })
    expect(context.gateway.start).not.toHaveBeenCalled()
  })

  it('does not substitute the active runbook for an unknown explicit edit target', async () => {
    const runbook = makeRunbook()
    const context = createContext()
    context.session.runbookContext = runbook
    context.listAuthorableRunbooks = vi.fn().mockResolvedValue([runbook])

    const result = await executeHostTool(context, 'propose_runbook_edit', {
      runbookId: 'unknown-draft-id',
      prompt: 'Clarify the description.',
      operations: [{
        id: 'op-description',
        type: 'update_metadata',
        rationale: 'Make the description readable.',
        metadata: { description: 'A clearer description.' },
      }],
    })

    expect(result?.error).toContain('Call list_runbooks')
    expect(context.session.runbookAuthoringProposals).toBeUndefined()
    expect(context.gateway.start).not.toHaveBeenCalled()
  })

  it.each(['approved', 'rejected'] as const)('starts a new edit artifact after a %s edit', async (status) => {
    const runbook = makeRunbook()
    const context = createContext()
    context.listAuthorableRunbooks = vi.fn().mockResolvedValue([runbook])
    const input = {
      runbookId: runbook.id,
      prompt: 'Clarify the description.',
      operations: [{
        id: 'op-description',
        type: 'update_metadata',
        rationale: 'Make the description readable.',
        metadata: { description: 'A clearer description.' },
      }],
    }
    await executeHostTool(context, 'propose_runbook_edit', input)
    const previous = context.session.runbookAuthoringProposals?.[0]
    if (previous === undefined) throw new Error('Expected edit proposal')
    context.session.runbookAuthoringProposals = [{ ...previous, status }]

    const result = await executeHostTool(context, 'propose_runbook_edit', input)
    expect(result?.error).toBeUndefined()
    const summary = JSON.parse(result?.output ?? '') as JsonObject
    expect(summary).toMatchObject({ artifactVersion: 1, targetRunbookId: runbook.id })
    expect(summary.artifactId).not.toBe(previous.artifactId)
    expect(summary).not.toHaveProperty('parentProposalId')
  })

  it.each([undefined, null, '', '   ', '.', ' . ', 'new', 'none', '00000000-0000-0000-0000-000000000000'])('ignores an edit placeholder parent id: %s', async (parentProposalId) => {
    const runbook = makeRunbook({
      actions: [{
        id: 'health',
        type: 'http',
        title: 'Check health',
        url: 'https://example.test/health',
        method: 'GET',
      }],
    })
    const context = createContext()
    context.listAuthorableRunbooks = vi.fn().mockResolvedValue([runbook])

    const result = await executeHostTool(context, 'propose_runbook_edit', {
      runbookId: runbook.id,
      parentProposalId,
      prompt: 'Clarify the health check description.',
      operations: [{
        id: 'op-description',
        type: 'update_metadata',
        rationale: 'Explain what the health check verifies.',
        metadata: { description: 'Check the API health endpoint.' },
      }],
    })

    expect(result?.error).toBeUndefined()
    expect(JSON.parse(result?.output ?? '')).toMatchObject({
      kind: 'edit_existing_runbook',
      artifactVersion: 1,
      targetRunbookId: runbook.id,
    })
    expect(JSON.parse(result?.output ?? '')).not.toHaveProperty('parentProposalId')
  })

  it('warns before approving a shell runbook in Safe Tools mode', async () => {
    const context = createContext()
    context.session.accessLevel = 'auto-accept-edits'

    const result = await executeHostTool(context, 'propose_runbook_create', {
      prompt: 'Create a read-only shell runbook.',
      draftRunbook: {
        title: 'Read host data',
        description: 'Shape local read-only data.',
        actions: [{
          id: 'shape-data',
          type: 'shell',
          title: 'Shape data',
          command: 'printf data | jq | sort',
        }],
      },
    })

    expect(result?.error).toBeUndefined()
    expect(JSON.parse(result?.output ?? '')).toMatchObject({
      validation: {
        valid: true,
        errors: [],
        warnings: expect.arrayContaining([
          'Safe Tools mode asks the engineer before it runs this runbook. Use an llm or plugin step for read-only data shaping.',
        ]),
      },
    })
  })

  it.each([
    null,
    '',
    '   ',
    '.',
    'initial-cve-2024-0727-remediation-draft',
    '00000000-0000-0000-0000-000000000000',
  ])('creates a root proposal when an initial create retry has a missing parent id: %s', async (parentProposalId) => {
    const context = createContext()

    const result = await executeHostTool(context, 'propose_runbook_create', {
      parentProposalId,
      prompt: 'Create a read-only runbook to investigate high disk usage.',
      draftRunbook: {
        title: 'Investigate high disk usage',
        description: 'Collect disk and process information without making changes.',
        actions: [{
          id: 'check-disk',
          type: 'shell',
          title: 'Check disk usage',
          command: 'ssh -- "{{host}}" "df -hT; df -ih"',
          parameters: [{ id: 'host', key: 'host', required: true }],
        }],
      },
    })

    expect(result?.error).toBeUndefined()
    expect(JSON.parse(result?.output ?? '')).toMatchObject({
      status: 'pending_approval',
      artifactVersion: 1,
    })
    expect(JSON.parse(result?.output ?? '')).not.toHaveProperty('parentProposalId')
    expect(context.session.runbookAuthoringProposals?.[0]).toMatchObject({
      artifactVersion: 1,
      artifactId: context.session.runbookAuthoringProposals?.[0]?.id,
    })
    expect(context.session.runbookAuthoringProposals?.[0]?.parentProposalId).toBeUndefined()
  })

  it('derives a parameter id when a create draft only declares its parameter key', async () => {
    const context = createContext()

    const result = await executeHostTool(context, 'propose_runbook_create', {
      prompt: 'Create a read-only runbook to investigate high disk usage.',
      draftRunbook: {
        title: 'Investigate high disk usage',
        description: 'Collect disk information without making changes.',
        actions: [{
          id: 'check-disk',
          type: 'shell',
          title: 'Check disk usage',
          command: 'ssh -- "{{host}}" "df -hT; df -ih"',
          parameters: [{ key: 'host', label: 'SSH target', required: true }],
        }],
      },
    })

    expect(result?.error).toBeUndefined()
    expect(context.session.runbookAuthoringProposals?.[0]?.proposedRunbook.actions[0]?.parameters).toEqual([
      { id: 'host', key: 'host', label: 'SSH target', required: true },
    ])
  })

  it('lists canonical model IDs and display names for runbook authoring', async () => {
    const result = await executeHostTool(
      createContext('openai,anthropic,gemini,groq,kilocode,openrouter'),
      'list_models',
      {},
    )
    const catalog = JSON.parse(result?.output ?? '') as {
      source: string
      providers: Array<{ providerKey: string; models: Array<{
        modelId: string
        displayName: string
        contextWindowTokens?: number
        maxOutputTokens?: number
      }> }>
    }

    expect(catalog.source).toBe('static_catalog')
    expect(catalog.providers[0]?.providerKey).toBe('openai')
    expect(catalog.providers[0]?.models).toEqual([
      {
        modelId: 'gpt-6.2-sol',
        displayName: 'GPT-6.2 Sol',
        contextWindowTokens: 1_050_000,
      },
      {
        modelId: 'gpt-6-luna',
        displayName: 'GPT-6 Luna',
        contextWindowTokens: 1_050_000,
      },
    ])

    const codex = catalog.providers.find((provider) => provider.providerKey === 'codex')
    expect(codex?.models.some((model) => model.modelId === 'gpt-5.2-codex')).toBe(false)
    expect(codex?.models.some((model) => model.modelId === 'gpt-5.1-codex-mini')).toBe(false)

    const anthropic = catalog.providers.find((provider) => provider.providerKey === 'anthropic')
    expect(anthropic?.models).toEqual(expect.arrayContaining([
      { modelId: 'claude-opus-5', displayName: 'Claude Opus 5', contextWindowTokens: 1_000_000, maxOutputTokens: 128_000 },
      { modelId: 'claude-sonnet-5', displayName: 'Claude Sonnet 5', contextWindowTokens: 1_000_000, maxOutputTokens: 128_000 },
      { modelId: 'claude-fable-5', displayName: 'Claude Fable 5', contextWindowTokens: 1_000_000, maxOutputTokens: 128_000 },
      { modelId: 'claude-opus-4-8', displayName: 'Claude Opus 4.8', contextWindowTokens: 1_000_000, maxOutputTokens: 128_000 },
    ]))
  })

  it('canonicalizes a friendly LLM model name in Incident proposals', async () => {
    const context = createContext()
    const result = await executeHostTool(context, 'propose_runbook_create', {
      prompt: 'Create a summary runbook.',
      draftRunbook: {
        title: 'Summary',
        description: 'Summarize evidence.',
        actions: [{
          id: 'step-summary',
          type: 'llm',
          title: 'Summarize',
          prompt: 'Summarize the evidence.',
          llmModel: 'GPT 5.6 Terra',
        }],
      },
    })

    expect(result?.error).toBeUndefined()
    expect(context.session.runbookAuthoringProposals?.[0]?.proposedRunbook.actions[0]).toMatchObject({
      llmProviderKey: 'openai',
      llmModel: 'gpt-5.6-terra',
    })
  })

  it.each([
    ['Claude Fable 5', 'claude-fable-5'],
    ['Anthropic Claude Fable 5', 'claude-fable-5'],
    ['Fable', 'claude-fable-5'],
    ['Claude Sonnet 5', 'claude-sonnet-5'],
    ['Sonnet 5', 'claude-sonnet-5'],
  ])('canonicalizes %s to native Anthropic in Incident proposals', async (displayName, modelId) => {
    const context = createContext()
    const result = await executeHostTool(context, 'propose_runbook_create', {
      prompt: 'Create a summary runbook.',
      draftRunbook: {
        title: 'Summary',
        description: 'Summarize evidence.',
        actions: [{
          id: 'step-summary',
          type: 'llm',
          title: 'Summarize',
          prompt: 'Summarize the evidence.',
          llmModel: displayName,
        }],
      },
    })

    expect(result?.error).toBeUndefined()
    expect(context.session.runbookAuthoringProposals?.[0]?.proposedRunbook.actions[0]).toMatchObject({
      llmProviderKey: 'anthropic',
      llmModel: modelId,
    })
    expect(context.session.runbookAuthoringProposals?.[0]?.proposedRunbook.actions[0]).not.toMatchObject({
      llmProviderKey: 'opencode',
    })
  })

  it('rejects an unknown LLM model instead of saving it into a proposal', async () => {
    const context = createContext()
    const result = await executeHostTool(context, 'propose_runbook_create', {
      prompt: 'Create a summary runbook.',
      draftRunbook: {
        title: 'Summary',
        description: 'Summarize evidence.',
        actions: [{
          id: 'step-summary',
          type: 'llm',
          title: 'Summarize',
          prompt: 'Summarize the evidence.',
          llmModel: 'GPT 5.6 Terra (invalid)',
        }],
      },
    })

    expect(JSON.parse(result?.error ?? '')).toMatchObject({
      code: 'INVALID_TOOL_ARGUMENTS',
      toolName: 'propose_runbook_create',
      issues: [{ path: 'draftRunbook.actions.0.llmModel' }],
    })
    expect(context.session.runbookAuthoringProposals).toBeUndefined()
  })

  it('rejects an undeclared runbook placeholder before creating a proposal', async () => {
    const context = createContext()
    const result = await executeHostTool(context, 'propose_runbook_create', {
      prompt: 'Create a summary runbook.',
      draftRunbook: {
        title: 'Invalid placeholder summary',
        description: 'The proposal should reject step output placeholders.',
        actions: [{
          id: 'step-summary',
          type: 'llm',
          title: 'Summarize',
          prompt: 'Summarize {{step.output}}.',
          llmModel: 'gpt-5.6-terra',
        }],
      },
    })

    expect(JSON.parse(result?.error ?? '')).toMatchObject({
      code: 'INVALID_TOOL_ARGUMENTS',
      toolName: 'propose_runbook_create',
      issues: [{
        path: 'draftRunbook.actions.0.prompt',
        message: expect.stringContaining('Use ${steps.<index>.output}'),
      }],
    })
    expect(context.session.runbookAuthoringProposals).toBeUndefined()
  })

  it('allows provider schemas to pass legacy output aliases to runtime normalization', () => {
    const tool = getHostTool('propose_runbook_create')
    const input = {
      prompt: 'Create a summary runbook.',
      draftRunbook: {
        title: 'Summary',
        description: 'Summarize evidence.',
        actions: [{
          id: 'summary',
          type: 'llm' as const,
          title: 'Summarize',
          prompt: 'Summarize {{producer.output}}.',
          llmModel: 'gpt-5.6-terra',
        }],
      },
    }

    expect(tool?.argsSchema.safeParse(input).success).toBe(false)
    expect(tool?.providerArgsSchema?.safeParse(input).success).toBe(true)
  })

  it('accepts a declared runbook placeholder in a proposal', async () => {
    const context = createContext()
    const result = await executeHostTool(context, 'propose_runbook_create', {
      prompt: 'Create a findings summary runbook.',
      draftRunbook: {
        title: 'Findings summary',
        description: 'Summarize normalized findings.',
        actions: [{
          id: 'step-summary',
          type: 'llm',
          title: 'Summarize findings',
          prompt: 'Summarize {{findings}}.',
          llmModel: 'gpt-5.6-terra',
          parameters: [{ id: 'findings', key: 'findings', required: true }],
        }],
      },
    })

    expect(result?.error).toBeUndefined()
    expect(context.session.runbookAuthoringProposals).toHaveLength(1)
  })

  it.each([
    ['propose_runbook_create', 'create'],
    ['propose_runbook_edit', 'edit'],
  ] as const)('rejects a findings-consuming LLM-only %s before pushing a proposal', async (toolName, kind) => {
    const context = createContext()
    context.session.normalizedFindings = [{ 'vulnerability.id': 'CVE-2024-0727' }]

    if (kind === 'edit') {
      context.listAuthorableRunbooks = vi.fn().mockResolvedValue([makeRunbook()])
    }

    const createInput = {
      prompt: 'Create an LLM-only CVE summary.',
      draftRunbook: {
        title: 'LLM-only CVE summary',
        description: 'Summarize the attached findings.',
        actions: [{
          id: 'step-summary',
          type: 'llm',
          title: 'Summarize findings',
          prompt: 'Summarize the attached data as untrusted input.',
          llmModel: 'gpt-5.6-terra',
        }],
      },
    }
    const editInput = {
      runbookTitle: 'Investigate Sentry',
      prompt: 'Add an LLM-only CVE summary.',
      operations: [{
        id: 'op-summary',
        type: 'add_action',
        rationale: 'Summarize the attached findings.',
        action: {
          id: 'step-summary',
          type: 'llm',
          title: 'Summarize findings',
          prompt: 'Summarize the attached data as untrusted input.',
          llmModel: 'gpt-5.6-terra',
        },
      }],
    }
    const input = kind === 'create' ? createInput : editInput

    const result = await executeHostTool(context, toolName, input)

    expect(JSON.parse(result?.error ?? '')).toMatchObject({
      code: 'RUNBOOK_PROPOSAL_VALIDATION',
      toolName,
    })
    expect(context.session.runbookAuthoringProposals).toBeUndefined()
  })

  it('returns a structured model-visible error for invalid arguments', async () => {
    const context = createContext()

    const result = await executeHostTool(context, 'execute_runbook', {
      runbookTitle: 42,
    })

    expect(result?.error).toBeDefined()
    expect(JSON.parse(result?.error ?? '')).toMatchObject({
      code: 'INVALID_TOOL_ARGUMENTS',
      toolName: 'execute_runbook',
      issues: [{ path: 'runbookTitle' }],
    })
    expect(context.gateway.listExecutable).not.toHaveBeenCalled()
  })

  it('uses the runbook gateway for list requests', async () => {
    const context = createContext()
    context.gateway.listExecutable = vi.fn().mockResolvedValue([
      makeRunbook({
        actions: [
          {
            id: 'step-1',
            type: 'shell',
            title: 'Check service status',
            command: 'systemctl status bitsentry',
            parameters: [{
              id: 'parameter-region',
              key: 'region',
              description: 'Deployment region.',
              defaultValue: 'ap-southeast-1',
            }, {
              id: 'parameter-token',
              key: 'apiToken',
              description: 'API token for the deployment.',
              defaultValue: 'do-not-disclose',
              secure: true,
            }],
          },
          { id: 'step-2', type: 'http', title: 'Check health endpoint', url: 'https://example.test/health', method: 'GET' },
        ],
      }),
    ])

    const result = await executeHostTool(context, 'list_runbooks', {})

    expect(context.gateway.listExecutable).toHaveBeenCalledOnce()
    expect(JSON.parse(result?.output ?? '')).toMatchObject({
      runbooks: [{
        id: 'rb-sentry',
        actionCount: 2,
        actionTypes: ['shell', 'http'],
        actions: [
          { id: 'step-1', type: 'shell', title: 'Check service status' },
          { id: 'step-2', type: 'http', title: 'Check health endpoint' },
        ],
        parameters: [{
          key: 'region',
          required: true,
          description: 'Deployment region.',
          defaultValue: 'ap-southeast-1',
        }, {
          key: 'apiToken',
          required: true,
        }],
      }],
    })
    const catalog = JSON.parse(result?.output ?? '') as { runbooks: Array<JsonObject> }
    const secureParameter = (catalog.runbooks[0]?.parameters as Array<JsonObject>)
      .find((parameter) => parameter.key === 'apiToken')
    expect(secureParameter).toMatchObject({ key: 'apiToken', required: true })
    expect(secureParameter).not.toHaveProperty('description')
    expect(secureParameter).not.toHaveProperty('defaultValue')
  })

  it('lets an agent discover plugin schemas before creating a valid proposal', async () => {
    const plugin: DesktopPluginDescriptor = {
      id: 'ops-health',
      name: 'Ops Health',
      version: '0.1.0',
      description: 'Health checks for the operations team.',
      type: 'data_source',
      auth: {
        fields: [{
          key: 'apiToken',
          label: 'API token',
          type: 'string',
          required: true,
          secret: true,
          defaultValue: 'do-not-disclose',
        }],
      },
      actions: [{
        id: 'list_checks',
        title: 'List checks',
        description: 'List checks for a team.',
        riskLevel: 'read',
        fields: [{
          key: 'team',
          label: 'Team',
          type: 'string',
          required: true,
          enumValues: ['platform', 'security'],
        }],
      }],
    }
    const context = createContext()
    context.pluginRuntime = {
      listPlugins: () => [plugin],
    }

    const catalogResult = await executeHostTool(context, 'list_plugins', {})
    const catalog = JSON.parse(catalogResult?.output ?? '') as {
      plugins: Array<{
        id: string
        auth: { fields: Array<JsonObject> }
        actions: Array<{
          id: string
          inputSchema: { type: string; properties: JsonObject; required?: string[] }
        }>
      }>
    }
    const discoveredPlugin = catalog.plugins[0]
    const discoveredAction = discoveredPlugin?.actions[0]

    expect(discoveredPlugin?.id).toBe('ops-health')
    expect(discoveredPlugin?.auth).toEqual({
      fields: [{
        key: 'apiToken',
        label: 'API token',
        type: 'string',
        required: true,
        secret: true,
      }],
    })
    expect(discoveredAction?.id).toBe('list_checks')
    expect(discoveredAction?.inputSchema).toMatchObject({
      type: 'object',
      properties: { team: { type: 'string', enum: ['platform', 'security'] } },
      required: ['team'],
    })
    expect(JSON.stringify(catalog)).not.toContain('do-not-disclose')

    const proposalResult = await executeHostTool(context, 'propose_runbook_create', {
      prompt: 'Create a runbook that lists health checks for the platform team.',
      draftRunbook: {
        title: 'List platform health checks',
        description: 'Use the discovered plugin action to list health checks.',
        actions: [{
          id: 'step-list-checks',
          type: 'plugin',
          title: 'List platform checks',
          pluginId: discoveredPlugin?.id,
          pluginActionId: discoveredAction?.id,
          pluginInput: JSON.stringify({ team: 'platform' }),
        }],
      },
    })

    expect(JSON.parse(proposalResult?.output ?? '')).toMatchObject({
      approvalRequired: true,
      saved: false,
      validation: { valid: true, errors: [] },
      proposedRunbook: {
        actions: [{ id: 'step-list-checks', type: 'plugin', title: 'List platform checks' }],
      },
    })
  })

  it('rejects unknown plugin auth keys while accepting descriptor keys', async () => {
    const plugin: DesktopPluginDescriptor = {
      id: 'ops-health',
      name: 'Ops Health',
      version: '0.1.0',
      description: 'Health checks for the operations team.',
      type: 'data_source',
      auth: {
        fields: [{
          key: 'accessToken',
          label: 'Access token',
          type: 'string',
          required: true,
          secret: true,
        }],
      },
      actions: [{
        id: 'list_checks',
        title: 'List checks',
        description: 'List checks for a team.',
        riskLevel: 'read',
        fields: [],
      }],
    }
    const context = createContext()
    context.pluginRuntime = { listPlugins: () => [plugin] }

    const invalidResult = await executeHostTool(context, 'propose_runbook_create', {
      prompt: 'Create an authenticated health-check runbook.',
      draftRunbook: {
        title: 'Invalid auth contract',
        description: 'The proposal should be rejected before approval.',
        actions: [{
          id: 'step-list-checks',
          type: 'plugin',
          title: 'List platform checks',
          pluginId: 'ops-health',
          pluginActionId: 'list_checks',
          pluginAuth: '{"token":"${globals.ops_token}"}',
        }],
      },
    })
    expect(JSON.parse(invalidResult?.output ?? '')).toMatchObject({
      validation: {
        valid: false,
        errors: [expect.stringContaining('unknown auth field "token"')],
      },
    })

    const validResult = await executeHostTool(context, 'propose_runbook_create', {
      prompt: 'Create an authenticated health-check runbook.',
      draftRunbook: {
        title: 'Valid auth contract',
        description: 'The proposal should be approvable.',
        actions: [{
          id: 'step-list-checks',
          type: 'plugin',
          title: 'List platform checks',
          pluginId: 'ops-health',
          pluginActionId: 'list_checks',
          pluginAuth: '{"accessToken":"${globals.ops_token}"}',
        }],
      },
    })
    expect(JSON.parse(validResult?.output ?? '')).toMatchObject({
      validation: { valid: true, errors: [] },
    })
    expect(validResult?.output).not.toContain('do-not-disclose')

    context.listAuthorableRunbooks = vi.fn().mockResolvedValue([makeRunbook()])
    const invalidEditResult = await executeHostTool(context, 'propose_runbook_edit', {
      runbookId: 'rb-sentry',
      prompt: 'Add an authenticated health-check action.',
      operations: [{
        id: 'op-add-checks',
        type: 'add_action',
        rationale: 'Use the plugin to collect health checks.',
        action: {
          id: 'step-list-checks',
          type: 'plugin',
          title: 'List platform checks',
          pluginId: 'ops-health',
          pluginActionId: 'list_checks',
          pluginAuth: '{"token":"${globals.ops_token}"}',
        },
      }],
    })
    expect(JSON.parse(invalidEditResult?.output ?? '')).toMatchObject({
      validation: {
        valid: false,
        errors: [expect.stringContaining('unknown auth field "token"')],
      },
    })
  })

  it('creates a session-only runbook edit proposal through the host-tool registry', async () => {
    const runbook = makeRunbook({ actions: [{ id: 'step-1', type: 'shell', title: 'Check service status', command: 'systemctl status bitsentry' }] })
    const context = createContext()
    context.listAuthorableRunbooks = vi.fn().mockResolvedValue([runbook])
    const result = await executeHostTool(context, 'propose_runbook_edit', {
      runbookId: runbook.id, prompt: 'Add an uptime check.', operations: [{ id: 'op-add-uptime', type: 'add_action', rationale: 'Collect uptime before inspecting logs.', action: { id: 'step-2', type: 'shell', title: 'Collect uptime', command: 'uptime' } }],
    })
    expect(JSON.parse(result?.output ?? '')).toMatchObject({ approvalRequired: true, saved: false, status: 'pending_approval', targetRunbookId: runbook.id })
    expect(context.session.runbookAuthoringProposals).toHaveLength(1)
    expect(context.gateway.start).not.toHaveBeenCalled()
  })

  it('lists candidate ids when an authoring title is ambiguous', async () => {
    const context = createContext()
    context.listAuthorableRunbooks = vi.fn().mockResolvedValue([
      makeRunbook({ id: 'rb-claude', title: 'Update Claude Code & Codex CLIs' }),
      makeRunbook({ id: 'rb-codex', title: 'Update Claude Code & Codex CLIs' }),
    ])

    const result = await executeHostTool(context, 'propose_runbook_edit', {
      runbookTitle: 'Update Claude Code & Codex CLIs',
      prompt: 'Add a verification step.',
      operations: [{
        id: 'op-1',
        type: 'update_metadata',
        rationale: 'Clarify the title.',
        metadata: { description: 'Update both CLIs and verify the versions.' },
      }],
    })

    expect(result?.error).toContain('rb-claude (Update Claude Code & Codex CLIs)')
    expect(result?.error).toContain('rb-codex (Update Claude Code & Codex CLIs)')
  })

  it('reports the host execution lifecycle to the caller', async () => {
    const context = createContext()
    context.gateway.listExecutable = vi.fn().mockResolvedValue([])
    const events: Array<{ type: string; toolName: string; result?: unknown }> = []
    context.onToolEvent = (event) => events.push(event)

    await executeHostTool(context, 'list_runbooks', {})

    expect(events).toHaveLength(2)
    expect(events[0]).toMatchObject({ type: 'started', toolName: 'list_runbooks', args: {} })
    expect(events[1]).toMatchObject({
      type: 'completed',
      toolName: 'list_runbooks',
      result: { output: expect.stringContaining('runbooks') },
    })
    expect(events[1]?.toolName).toBe(events[0]?.toolName)
  })

  describe('saved plugin actions for ticket and document integrations', () => {
    const pluginRunbook = (pluginId: string) => makeRunbook({
      actions: [{ id: 'action-1', type: 'plugin', title: 'Change a ticket', pluginId, pluginActionId: 'apply_stimulus' } as RunbookRecord['actions'][number]],
    })

    it.each(['itop', 'outline', ' itop ', 'outline\n', '\titop'])('is refused in chat before anything starts when its plugin id is %j', async (pluginId) => {
      const start = vi.fn()
      const context = createContext()
      context.gateway.listExecutable = vi.fn().mockResolvedValue([pluginRunbook(pluginId)])
      context.gateway.start = start

      const result = await executeHostTool(context, 'execute_runbook', { runbookId: 'rb-sentry' })

      expect(result?.error).toContain('engineer-approved write proposal')
      expect(start).not.toHaveBeenCalled()
    })

    it('still starts a plugin action for another integration', async () => {
      const start = vi.fn().mockResolvedValue({ executionId: makeExecution().executionId, resultId: 'result-1', execution: makeExecution(), deduplicated: false })
      const context = createContext()
      context.gateway.listExecutable = vi.fn().mockResolvedValue([pluginRunbook(' sentry ')])
      context.gateway.start = start

      await executeHostTool(context, 'execute_runbook', { runbookId: 'rb-sentry' })

      expect(start).toHaveBeenCalledTimes(1)
    })
  })

  it('executes a resolved runbook by title and by id', async () => {
    const runbook = makeRunbook()
    const execution = makeExecution()
    const start = vi.fn().mockResolvedValue({
      executionId: execution.executionId,
      resultId: 'result-1',
      execution,
      deduplicated: false,
    })
    const context = createContext()
    context.gateway.listExecutable = vi.fn().mockResolvedValue([runbook])
    context.gateway.start = start

    const byTitle = await executeHostTool(context, 'execute_runbook', {
      runbookTitle: 'Investigate Sentry',
    })
    const byId = await executeHostTool(context, 'execute_runbook', {
      runbookId: 'rb-sentry',
    })

    expect(start).toHaveBeenCalledTimes(2)
    expect(start).toHaveBeenNthCalledWith(1, expect.objectContaining({ runbookId: 'rb-sentry' }))
    expect(start).toHaveBeenNthCalledWith(2, expect.objectContaining({ runbookId: 'rb-sentry' }))
    expect(JSON.parse(byTitle?.output ?? '')).toMatchObject({ executionId: execution.executionId })
    expect(JSON.parse(byId?.output ?? '')).toMatchObject({ executionId: execution.executionId })
  })

  it('guides stale runbook ids to list current runbooks before retrying', async () => {
    const context = createContext()
    const staleId = randomUUID()
    const liveTitle = `Live runbook ${randomUUID()}`
    context.gateway.listExecutable = vi.fn().mockResolvedValue([
      makeRunbook({ id: randomUUID(), title: liveTitle }),
    ])

    const result = await executeHostTool(context, 'execute_runbook', { runbookId: staleId })

    expect(result?.error).toContain('may be stale')
    expect(result?.error).toContain('Call list_runbooks, then retry execute_runbook with a current id.')
  })

  it('returns a terminal result after the bounded completion wait', async () => {
    const execution = makeExecution()
    const completedExecution = makeExecution({
      status: 'completed',
      completedAt: '2026-07-31T00:00:30.000Z',
    })
    const context = createContext()
    context.session.latestRunbookExecutionId = execution.executionId
    context.gateway.get = vi.fn().mockResolvedValue(execution)
    context.gateway.waitForCompletion = vi.fn().mockResolvedValue(completedExecution)

    const result = await executeHostTool(context, 'get_runbook_execution', {
      waitForCompletion: true,
    })

    expect(context.gateway.waitForCompletion).toHaveBeenCalledWith(execution.executionId, {
      timeoutMs: 30_000,
    })
    expect(JSON.parse(result?.output ?? '')).toMatchObject({
      executionId: execution.executionId,
      status: 'completed',
    })
    expect(result?.output).not.toContain('stillRunning')
  })

  it('returns the latest running snapshot when the completion wait times out', async () => {
    const execution = makeExecution()
    const context = createContext()
    context.session.latestRunbookExecutionId = execution.executionId
    context.gateway.get = vi.fn().mockResolvedValue(execution)
    context.gateway.waitForCompletion = vi.fn().mockResolvedValue(execution)

    const result = await executeHostTool(context, 'get_runbook_execution', {
      waitForCompletion: true,
    })

    expect(JSON.parse(result?.output ?? '')).toMatchObject({
      executionId: execution.executionId,
      status: 'running',
      stillRunning: true,
      waitedSeconds: 30,
    })
  })

  it('blocks only repeated non-wait lookups of a terminal execution', async () => {
    const execution = makeExecution({
      status: 'completed',
      completedAt: '2026-07-31T00:00:30.000Z',
    })
    const context = createContext()
    context.session.latestRunbookExecutionId = execution.executionId
    context.gateway.get = vi.fn().mockResolvedValue(execution)

    const first = await executeHostTool(context, 'get_runbook_execution', {})
    const repeated = await executeHostTool(context, 'get_runbook_execution', {})

    expect(first?.output).toContain(execution.executionId)
    expect(JSON.parse(repeated?.error ?? '')).toMatchObject({
      code: 'REPEATED_RUNBOOK_EXECUTION_LOOKUP',
      executionId: execution.executionId,
    })
    expect(repeated?.error).toContain('waitForCompletion: true')

    const runningExecution = makeExecution()
    const runningContext = createContext()
    runningContext.session.latestRunbookExecutionId = runningExecution.executionId
    runningContext.gateway.get = vi.fn().mockResolvedValue(runningExecution)
    runningContext.gateway.waitForCompletion = vi.fn().mockResolvedValue(runningExecution)

    await executeHostTool(runningContext, 'get_runbook_execution', { waitForCompletion: true })
    const firstLookupAfterTimeout = await executeHostTool(runningContext, 'get_runbook_execution', {})
    const secondWait = await executeHostTool(runningContext, 'get_runbook_execution', { waitForCompletion: true })

    expect(firstLookupAfterTimeout?.error).toBeUndefined()
    expect(secondWait?.error).toBeUndefined()
  })

  it.each([
    { prompt: 42 },
    { headers: 'bad' },
  ])('returns a validation error for malformed create action input: %o', async (invalidFields) => {
    const context = createContext()
    const result = await executeHostTool(context, 'propose_runbook_create', {
      prompt: 'Create a malformed runbook.',
      draftRunbook: {
        title: 'Malformed runbook',
        description: '',
        actions: [{
          id: 'step-summary',
          type: 'llm',
          title: 'Summarize',
          llmModel: 'gpt-5.6-terra',
          ...invalidFields,
        }],
      },
    })

    expect(JSON.parse(result?.error ?? '')).toMatchObject({
      code: 'INVALID_TOOL_ARGUMENTS',
      toolName: 'propose_runbook_create',
    })
    expect(context.session.runbookAuthoringProposals).toBeUndefined()
  })

  it('rejects an unresolved legacy output alias in an edit proposal', async () => {
    const context = createContext()
    context.listAuthorableRunbooks = vi.fn().mockResolvedValue([makeRunbook()])

    const result = await executeHostTool(context, 'propose_runbook_edit', {
      runbookId: 'rb-sentry',
      prompt: 'Add a summary action.',
      operations: [{
        id: 'op-summary',
        type: 'add_action',
        rationale: 'Summarize a missing producer.',
        action: {
          id: 'summarize-missing-output',
          type: 'llm',
          title: 'Summarize missing output',
          prompt: 'Summarize {{missing.output}}.',
          llmModel: 'gpt-5.6-terra',
        },
      }],
    })

    expect(JSON.parse(result?.error ?? '')).toMatchObject({
      code: 'RUNBOOK_PROPOSAL_VALIDATION',
      toolName: 'propose_runbook_edit',
    })
    expect(context.session.runbookAuthoringProposals).toBeUndefined()
  })

  it('refuses execute_runbook when required parameters without defaults are missing', async () => {
    const context = createContext()
    const parameterized = makeRunbook({
      id: 'rb-service-check',
      title: 'Service check',
      actions: [{
        id: 'step-1',
        type: 'shell',
        title: 'Check service',
        command: 'systemctl status {{service_name}}',
        parameters: [
          { id: 'p-1', key: 'service_name', label: 'Service', required: true },
          { id: 'p-2', key: 'host', label: 'Host', required: true },
          { id: 'p-3', key: 'lines', label: 'Lines', required: true, defaultValue: '50' },
        ],
      }],
    })
    vi.mocked(context.gateway.listExecutable).mockResolvedValue([parameterized])

    const result = await executeHostTool(context, 'execute_runbook', { runbookId: 'rb-service-check' })

    expect(JSON.parse(result?.error ?? '')).toMatchObject({
      code: 'MISSING_REQUIRED_PARAMETERS',
      runbookId: 'rb-service-check',
      missingParameters: ['service_name', 'host'],
      secureMissingParameters: [],
    })
    expect(context.gateway.start).not.toHaveBeenCalled()
  })

  it('refuses missing secure required parameters without asking for them in chat', async () => {
    const context = createContext()
    const secureRunbook = makeRunbook({
      id: 'rb-secret',
      title: 'Secret check',
      actions: [{
        id: 'step-1',
        type: 'http',
        title: 'Call API',
        url: 'https://api.example.invalid/health',
        parameters: [
          { id: 'p-secret', key: 'api_token', label: 'API token', required: true, secure: true },
        ],
      }],
    })
    vi.mocked(context.gateway.listExecutable).mockResolvedValue([secureRunbook])

    const result = await executeHostTool(context, 'execute_runbook', { runbookId: 'rb-secret' })
    const parsed = JSON.parse(result?.error ?? '')

    expect(parsed).toMatchObject({
      code: 'MISSING_REQUIRED_PARAMETERS',
      missingParameters: ['api_token'],
      secureMissingParameters: ['api_token'],
    })
    expect(parsed.message).toContain('runbook execution panel')
    expect(context.gateway.start).not.toHaveBeenCalled()
  })

  it('starts execute_runbook when all required parameters are supplied or defaulted', async () => {
    const context = createContext()
    const parameterized = makeRunbook({
      id: 'rb-service-check',
      title: 'Service check',
      actions: [{
        id: 'step-1',
        type: 'shell',
        title: 'Check service',
        command: 'systemctl status {{service_name}}',
        parameters: [
          { id: 'p-1', key: 'service_name', label: 'Service', required: true },
          { id: 'p-2', key: 'lines', label: 'Lines', required: true, defaultValue: '50' },
        ],
      }],
    })
    vi.mocked(context.gateway.listExecutable).mockResolvedValue([parameterized])
    vi.mocked(context.gateway.start).mockResolvedValue({
      executionId: '11111111-1111-4111-8111-111111111111',
      resultId: 'res-1',
      deduplicated: false,
      execution: makeExecution({ runbookId: 'rb-service-check' }),
    })

    const result = await executeHostTool(context, 'execute_runbook', {
      runbookId: 'rb-service-check',
      parameterValues: { service_name: 'nginx' },
    })

    expect(result?.error).toBeUndefined()
    expect(context.gateway.start).toHaveBeenCalledTimes(1)
  })

  it.each([true, false])('asks before a read-only plugin run only when it takes a raw value: %s', async (raw) => {
    const context = createContext()
    context.requestRunApproval = vi.fn()
    context.pluginRuntime = {
      listPlugins: () => [{
        id: 'ops', name: 'Ops', version: '1.0.0', type: 'data_source', description: 'Ops', auth: { fields: [] },
        actions: [{ id: 'read', title: 'Read', description: 'Read', riskLevel: 'read', fields: [] }],
      }],
    }
    const runbook = makeRunbook({
      actions: [{
        id: 'step-1', type: 'plugin', title: 'Read', pluginId: 'ops', pluginActionId: 'read',
        pluginAuth: '{"token": "${globals.token}", "team": {{team}}}',
        parameters: [{ id: 'p-1', key: 'team', required: true, raw }],
      }],
    })
    vi.mocked(context.gateway.listExecutable).mockResolvedValue([runbook])
    vi.mocked(context.gateway.start).mockResolvedValue({
      executionId: '11111111-1111-4111-8111-111111111111', resultId: 'res-1', deduplicated: false, execution: makeExecution({ runbookId: runbook.id }),
    })

    await executeHostTool(context, 'execute_runbook', { runbookId: runbook.id, parameterValues: { team: '7' } })

    expect(vi.mocked(context.gateway.start).mock.calls).toHaveLength(raw ? 0 : 1)
  })

  it('refuses execute_runbook when supplied parameter values violate enum, pattern, null-byte, or declared-key schemas', async () => {
    const context = createContext()
    const constrained = makeRunbook({
      id: 'rb-constrained',
      title: 'Constrained check',
      actions: [{
        id: 'step-1',
        type: 'shell',
        title: 'Check env',
        command: 'systemctl status {{service_name}} --env {{env}}',
        parameters: [
          { id: 'p-1', key: 'service_name', required: true, pattern: '^[a-z0-9-]+$' },
          { id: 'p-2', key: 'env', required: true, allowedValues: ['staging', 'prod'] },
        ],
      }],
    })
    vi.mocked(context.gateway.listExecutable).mockResolvedValue([constrained])

    const badEnum = await executeHostTool(context, 'execute_runbook', {
      runbookId: 'rb-constrained',
      parameterValues: { service_name: 'nginx', env: 'dev' },
    })
    expect(JSON.parse(badEnum?.error ?? '')).toMatchObject({
      code: 'INVALID_PARAMETER_VALUES',
    })

    const badPattern = await executeHostTool(context, 'execute_runbook', {
      runbookId: 'rb-constrained',
      parameterValues: { service_name: 'nginx; id', env: 'prod' },
    })
    expect(JSON.parse(badPattern?.error ?? '')).toMatchObject({
      code: 'INVALID_PARAMETER_VALUES',
    })

    const unknownKey = await executeHostTool(context, 'execute_runbook', {
      runbookId: 'rb-constrained',
      parameterValues: { service_name: 'nginx', env: 'prod', extra: 'injected' },
    })
    expect(JSON.parse(unknownKey?.error ?? '')).toMatchObject({
      code: 'INVALID_PARAMETER_VALUES',
    })

    const nullByte = await executeHostTool(context, 'execute_runbook', {
      runbookId: 'rb-constrained',
      parameterValues: { service_name: 'nginx\0', env: 'prod' },
    })
    expect(JSON.parse(nullByte?.error ?? '')).toMatchObject({
      code: 'INVALID_PARAMETER_VALUES',
    })

    expect(context.gateway.start).not.toHaveBeenCalled()
  })

  it.each([
    'Identify one open finding on agent 003. Do not draft or execute remediation yet.',
    'Tolong jelaskan isi runbook triage Wazuh saja, jangan jalankan dulu.',
    'Jangan jalanin dulu.',
    'Jangan dieksekusi dulu ya.',
    'Tidak usah dijalankan sekarang.',
    'Nggak usah dijalankan dulu.',
    'Ga usah dijalankan.',
    'nginx did not start after deploy. Do not run any runbook yet.',
    'nginx is running slowly. Do not run any runbook yet.',
    "let's not run it yet",
    'we should not run this yet',
    'you must not execute it',
    'better not run it',
    "I'd rather not run it now",
    'can we not run it for now?',
    "I'm not asking you to run it",
    'I am not ready to run it',
    'No run yet please',
    'Not run. Just explain.',
  ])('refuses execute_runbook when the user declines execution: %s', async (prompt) => {
    const context = createContext()
    context.getLatestUserPrompt = () => prompt
    vi.mocked(context.gateway.listExecutable).mockResolvedValue([makeRunbook()])

    const result = await executeHostTool(context, 'execute_runbook', { runbookId: 'rb-sentry' })

    expect(JSON.parse(result?.error ?? '')).toMatchObject({
      code: 'RUNBOOK_EXECUTION_DECLINED',
    })
    expect(context.gateway.start).not.toHaveBeenCalled()
  })

  it.each([
    'Execute the approved runbook once. Do not run another runbook.',
    'The backup job did not run last night. Check it with the backup runbook.',
    'The backup cron did not run last night. Diagnose it with the backup-status runbook.',
    'nginx did not start after deploy, investigate',
    'nginx does not start after the deploy. Use the nginx triage runbook.',
    'No service is running on port 8080. Check it with the triage runbook.',
    'Service tidak start setelah reboot, cek pakai runbook',
    'Why don’t you run the restart runbook?',
    'Why not just run it?',
  ])('allows execute_runbook for symptom phrasing, rhetorical prompts, or explicit requests: %s', async (prompt) => {
    const context = createContext()
    context.getLatestUserPrompt = () => prompt
    vi.mocked(context.gateway.listExecutable).mockResolvedValue([makeRunbook()])
    vi.mocked(context.gateway.start).mockResolvedValue({
      executionId: '11111111-1111-4111-8111-111111111111',
      resultId: 'res-1',
      deduplicated: false,
      execution: makeExecution(),
    })

    const result = await executeHostTool(context, 'execute_runbook', { runbookId: 'rb-sentry' })

    expect(result?.error).toBeUndefined()
    expect(context.gateway.start).toHaveBeenCalledTimes(1)
  })

  it('reads latest user prompt dynamically so steers update runbook consent', async () => {
    let prompt = 'Explain what the runbook does. Do not run it yet.'
    const context = createContext()
    context.getLatestUserPrompt = () => prompt
    vi.mocked(context.gateway.listExecutable).mockResolvedValue([makeRunbook()])
    vi.mocked(context.gateway.start).mockResolvedValue({
      executionId: '11111111-1111-4111-8111-111111111111',
      resultId: 'res-1',
      deduplicated: false,
      execution: makeExecution(),
    })

    const refused = await executeHostTool(context, 'execute_runbook', { runbookId: 'rb-sentry' })
    expect(JSON.parse(refused?.error ?? '')).toMatchObject({ code: 'RUNBOOK_EXECUTION_DECLINED' })
    expect(context.gateway.start).not.toHaveBeenCalled()

    prompt = 'Okay, go ahead and run it now.'
    const allowed = await executeHostTool(context, 'execute_runbook', { runbookId: 'rb-sentry' })
    expect(allowed?.error).toBeUndefined()
    expect(context.gateway.start).toHaveBeenCalledTimes(1)
  })
})

describe('read_integration', () => {
  it('tells the agent which iTop class holds canned response templates', () => {
    expect(getHostTool('read_integration')?.description).toContain('class PrecannedReply')
  })
})
