import {
  AgentRuntimeService as SharedAgentRuntimeService,
  type AgentRuntimeDebugHooks,
  type AgentRuntimeIncidentHistoryLoader,
  type AgentRuntimeIncidentHistorySaver,
  type AgentRuntimeLlmAdapter,
  type AgentRuntimeRunbookGateway,
  type AgentRuntimeRunbookStore,
  type AgentRuntimeWindow,
} from './agent-runtime.service.js'
import type { DesktopConnectorRuntimeService } from '@bitsentry-ce/core/features/connectors'
import type { RunbookAuthoringProposalPersistence } from '@bitsentry-ce/core/features/runbooks'
import type { AgentQueuePersistence } from '@bitsentry-ce/core/features/agent-runtime'
import type { ExternalMcpGatewayPort } from '@bitsentry-ce/core/features/mcp'

export type DesktopAgentRuntimeBindings = {
  AgentRuntimeService: new (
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
  ) => SharedAgentRuntimeService
}

export function createDesktopAgentRuntimeBindings(
  debugHooks: AgentRuntimeDebugHooks,
): DesktopAgentRuntimeBindings {
  return {
    AgentRuntimeService: class AgentRuntimeService extends SharedAgentRuntimeService {
      constructor(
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
      ) {
        super(
          windowGetter,
          llmAdapter,
          runbookGateway,
          debugHooks,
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
    },
  }
}
