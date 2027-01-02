/**
 * Agent Runtime IPC Handlers
 *
 * IPC bridge and service composition helpers for the desktop agent runtime.
 */

import type { AgentSnapshotReply } from '@bitsentry-ce/components/chat/types'
import { z } from 'zod'
import type {
  AgentQueueUpdateInput,
  AgentStartInput,
  AgentSendInput,
  AgentSessionStatus,
  RunbookContext,
  ToolResult,
} from '@bitsentry-ce/core/features/agent-runtime/types'
import type { DesktopConnectorRuntimeService } from '@bitsentry-ce/core/features/connectors'
import type { RunbookContextV1 } from '@bitsentry-ce/core/features/runbooks/desktop-runbook.types'
import type { RunbookAuthoringProposalPersistence } from '@bitsentry-ce/core/features/runbooks'
import type { AgentQueuePersistence } from '@bitsentry-ce/core/features/agent-runtime'
import type { ExternalMcpGatewayPort } from '@bitsentry-ce/core/features/mcp'
import type {
  AgentRuntimeIncidentHistoryLoader,
  AgentRuntimeIncidentHistorySaver,
  AgentRuntimeLlmAdapter,
  AgentRuntimeRunbookGateway,
  AgentRuntimeRunbookStore,
  AgentRuntimeWindow,
  RunbookAuthoringProposalDecisionResult,
  RunbookAuthoringProposalReview,
} from './agent-runtime.service.js'

export interface AgentRuntimeSessionController {
  start(input: AgentStartInput): Promise<string>
  send(input: AgentSendInput): Promise<string>
  cancel(sessionId: string): void
  updateQueue(input: AgentQueueUpdateInput): void
  restoreQueue(incidentThreadId: string): Promise<{ sessionId: string; snapshot: AgentSnapshotReply } | null>
  destroy(): Promise<void>
  getStatus(sessionId: string): AgentSessionStatus
  getSnapshot(sessionId: string): AgentSnapshotReply
  listRunbookAuthoringProposals(input: { sessionId?: string; incidentThreadId?: string }): Promise<RunbookAuthoringProposalReview[]>
  approveRunbookAuthoringProposal(input: { sessionId?: string; incidentThreadId?: string; proposalId: string; approvedOperationIds?: string[] }): Promise<RunbookAuthoringProposalDecisionResult>
  rejectRunbookAuthoringProposal(input: { sessionId?: string; incidentThreadId?: string; proposalId: string; reason?: string }): Promise<RunbookAuthoringProposalDecisionResult>
  requestRunbookAuthoringRevision(input: { sessionId?: string; incidentThreadId?: string; proposalId: string; requestedEdit: string }): Promise<RunbookAuthoringProposalDecisionResult>
  restoreRunbookAuthoringProposal(input: { sessionId?: string; incidentThreadId?: string; proposalId: string }): Promise<RunbookAuthoringProposalDecisionResult>
  decideRunbookRun(input: { approvalId: string; approved: boolean }): Promise<void>
  decideMcpToolCall(approvalId: string, approved: boolean): Promise<ToolResult>
}

export interface AgentHandlerDependencies {
  agentRuntime: AgentRuntimeSessionController
  runbookGateway?: AgentRuntimeRunbookGateway
}

export interface AgentServiceDependencies {
  llmAdapter: AgentRuntimeLlmAdapter
  runbookGateway?: AgentRuntimeRunbookGateway
  runbookStore?: AgentRuntimeRunbookStore
  onRunbooksChanged?: () => void
  connectorRuntime?: DesktopConnectorRuntimeService
  authoringProposalStore?: RunbookAuthoringProposalPersistence
  loadIncidentMessages?: AgentRuntimeIncidentHistoryLoader
  saveIncidentMessages?: AgentRuntimeIncidentHistorySaver
  queueStore?: AgentQueuePersistence
  mcpGateway?: ExternalMcpGatewayPort
  windowGetter: () => AgentRuntimeWindow | null
}

export type AgentRuntimeServiceClass = new (
  windowGetter: () => AgentRuntimeWindow | null,
  llmAdapter: AgentRuntimeLlmAdapter,
  runbookGateway?: AgentRuntimeRunbookGateway,
  runbookStore?: AgentRuntimeRunbookStore,
  onRunbooksChanged?: () => void,
  connectorRuntime?: DesktopConnectorRuntimeService,
  authoringProposalStore?: RunbookAuthoringProposalPersistence,
  loadIncidentMessages?: AgentRuntimeIncidentHistoryLoader,
  saveIncidentMessages?: AgentRuntimeIncidentHistorySaver,
  queueStore?: AgentQueuePersistence,
  mcpGateway?: ExternalMcpGatewayPort,
) => AgentRuntimeSessionController

export function createDesktopAgentService(
  dependencies: AgentServiceDependencies,
  services: { AgentRuntimeService: AgentRuntimeServiceClass },
): AgentRuntimeSessionController {
  const { llmAdapter, runbookGateway, runbookStore, onRunbooksChanged, connectorRuntime, authoringProposalStore, loadIncidentMessages, saveIncidentMessages, queueStore, mcpGateway, windowGetter } = dependencies
  return new services.AgentRuntimeService(
    windowGetter,
    llmAdapter,
    runbookGateway,
    runbookStore,
    onRunbooksChanged,
    connectorRuntime,
    authoringProposalStore,
    loadIncidentMessages,
    saveIncidentMessages,
    queueStore,
    mcpGateway,
  )
}

export type DesktopAgentHandlers = {
  'agent:start'(payload: unknown): Promise<{ sessionId: string }>
  'agent:send'(payload: unknown): Promise<{ sessionId: string }>
  'agent:cancel'(payload: unknown): Promise<void>
  'agent:updateQueue'(payload: unknown): Promise<void>
  'agent:restoreQueue'(payload: unknown): Promise<{ sessionId: string; snapshot: AgentSnapshotReply } | null>
  'agent:getStatus'(payload: unknown): Promise<AgentSessionStatus | null>
  'agent:getSnapshot'(payload: unknown): Promise<AgentSnapshotReply | null>
  'agent:listRunbookAuthoringProposals'(payload: unknown): Promise<RunbookAuthoringProposalReview[]>
  'agent:approveRunbookAuthoringProposal'(payload: unknown): Promise<RunbookAuthoringProposalDecisionResult>
  'agent:rejectRunbookAuthoringProposal'(payload: unknown): Promise<RunbookAuthoringProposalDecisionResult>
  'agent:requestRunbookAuthoringRevision'(payload: unknown): Promise<RunbookAuthoringProposalDecisionResult>
  'agent:restoreRunbookAuthoringProposal'(payload: unknown): Promise<RunbookAuthoringProposalDecisionResult>
  'agent:decideRunbookRun'(payload: unknown): Promise<void>
  'agent:decideMcpToolCall'(payload: unknown): Promise<ToolResult>
}

function nullWhenSessionMissing<T>(read: () => T): Promise<T | null> {
  try {
    return Promise.resolve(read())
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Session not found:')) return Promise.resolve(null)
    throw error
  }
}

export function createDesktopAgentHandlers(
  dependencies: AgentHandlerDependencies,
): DesktopAgentHandlers {
  const { agentRuntime, runbookGateway } = dependencies

  const resolveRunbookContext = async <T extends AgentStartInput | AgentSendInput>(
    input: T,
  ): Promise<T> => {
    if (input.runbookId === undefined) {
      return input
    }
    if (runbookGateway === undefined) {
      throw new Error('Runbook gateway is not configured')
    }

    const context = await runbookGateway.getRunbookContext(input.runbookId)
    if (
      input.runbookRevisionNumber !== undefined &&
      input.runbookRevisionNumber !== context.runbook.revisionNumber
    ) {
      throw new Error(
        `Runbook '${input.runbookId}' changed before this message could be sent`,
      )
    }

    return {
      ...input,
      runbookRevisionNumber: context.runbook.revisionNumber,
      runbookContext: toAgentRunbookContext(context),
    }
  }

  return {
    'agent:start': async (payload: unknown): Promise<{ sessionId: string }> => {
      const input = await resolveRunbookContext(agentStartInputSchema.parse(payload))
      const sessionId = await agentRuntime.start(input)
      return { sessionId }
    },

    'agent:send': async (payload: unknown): Promise<{ sessionId: string }> => {
      const input = await resolveRunbookContext(agentSendInputSchema.parse(payload))
      const sessionId = await agentRuntime.send(input)
      return { sessionId }
    },

    'agent:cancel': (payload: unknown): Promise<void> => {
      const input = payload as { sessionId: string }
      agentRuntime.cancel(input.sessionId)
      return Promise.resolve()
    },

    'agent:updateQueue': (payload: unknown): Promise<void> => {
      // The IPC dispatcher validates the payload against its schema first.
      agentRuntime.updateQueue(payload as AgentQueueUpdateInput)
      return Promise.resolve()
    },

    'agent:restoreQueue': (payload: unknown): Promise<{ sessionId: string; snapshot: AgentSnapshotReply } | null> => {
      const input = payload as { incidentThreadId: string }
      return agentRuntime.restoreQueue(input.incidentThreadId)
    },

    'agent:getStatus': (
      payload: unknown,
    ): Promise<AgentSessionStatus | null> => {
      const input = payload as { sessionId: string }
      return nullWhenSessionMissing(() => agentRuntime.getStatus(input.sessionId))
    },

    'agent:getSnapshot': (
      payload: unknown,
    ): Promise<AgentSnapshotReply | null> => {
      const input = payload as { sessionId: string }
      return nullWhenSessionMissing(() => agentRuntime.getSnapshot(input.sessionId))
    },
    'agent:listRunbookAuthoringProposals': (payload: unknown): Promise<RunbookAuthoringProposalReview[]> => agentRuntime.listRunbookAuthoringProposals(payload as { sessionId?: string; incidentThreadId?: string }),
    'agent:approveRunbookAuthoringProposal': (payload: unknown): Promise<RunbookAuthoringProposalDecisionResult> => agentRuntime.approveRunbookAuthoringProposal(payload as { sessionId?: string; incidentThreadId?: string; proposalId: string; approvedOperationIds?: string[] }),
    'agent:rejectRunbookAuthoringProposal': (payload: unknown): Promise<RunbookAuthoringProposalDecisionResult> => agentRuntime.rejectRunbookAuthoringProposal(payload as { sessionId?: string; incidentThreadId?: string; proposalId: string; reason?: string }),
    'agent:requestRunbookAuthoringRevision': (payload: unknown): Promise<RunbookAuthoringProposalDecisionResult> => agentRuntime.requestRunbookAuthoringRevision(payload as { sessionId?: string; incidentThreadId?: string; proposalId: string; requestedEdit: string }),
    'agent:restoreRunbookAuthoringProposal': (payload: unknown): Promise<RunbookAuthoringProposalDecisionResult> => agentRuntime.restoreRunbookAuthoringProposal(payload as { sessionId?: string; incidentThreadId?: string; proposalId: string }),
    'agent:decideRunbookRun': (payload: unknown): Promise<void> => agentRuntime.decideRunbookRun(payload as { approvalId: string; approved: boolean }),
    'agent:decideMcpToolCall': (payload: unknown): Promise<ToolResult> => {
      const input = mcpToolDecisionSchema.parse(payload)
      return agentRuntime.decideMcpToolCall(input.approvalId, input.approved)
    },
  }
}

const mcpToolDecisionSchema = z.object({
  approvalId: z.string().min(1),
  approved: z.boolean(),
}).strict()

const agentStartInputSchema = z.custom<AgentStartInput>(
  (value) =>
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { prompt?: unknown }).prompt === 'string' &&
    (value as { prompt: string }).prompt.trim().length > 0,
  { message: 'Invalid agent:start input' },
)

const agentSendInputSchema = z.custom<AgentSendInput>(
  (value) =>
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { message?: unknown }).message === 'string' &&
    (value as { message: string }).message.trim().length > 0,
  { message: 'Invalid agent:send input' },
)

function toAgentRunbookContext(context: RunbookContextV1): RunbookContext {
  return {
    id: context.runbook.id,
    title: context.runbook.title,
    description: context.runbook.description,
    actions: context.actions.map((action) => ({
      id: action.id,
      type: action.type,
      title: action.title,
      ...action.payload,
    })),
  }
}
