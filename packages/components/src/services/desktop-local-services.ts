import type { JsonObject } from '../json.types'
import type {
  CustomerReportIntake,
  CustomerReportIntakeAnswerInput,
  CustomerReportIntakeDismissInput,
  CustomerReportIntakeResult,
  ConnectorConnection,
  ConnectorConnectionInput,
  ConnectorOperation,
  ConnectorResource,
  LinkedResourceInput,
} from "@bitsentry-ce/core/features/connectors";
import type { AgentEventPayload, AgentSnapshotReply } from '../chat/types'
import { subscribeToFullExecutions } from './subscribeToFullExecutions'
import { getRunbookResultHistory } from '../runbook/executionEvents'
import type {
  AgentEvent,
  AgentQueueUpdateRequest,
  AgentSendRequest,
  AgentSessionStatus,
  AgentStartRequest,
  AuthSessionState,
  AvailableConnector,
  BitsentryServicePorts,
  CreateErrorSourceInput,
  ErrorSourceRow,
  ErrorSourceSyncResult,
  GlobalVariable,
  GlobalVariableInput,
  GlobalVariablePatch,
  LLMProviderDto,
  LLMProviderListResponse,
  LogLevelThreshold,
  ConnectorActionExecutionResult,
  ConnectorDescriptor,
  ConnectorInstallSummary,
  RunbookActionRecord,
  RunbookAuthoringProposalDecisionResult,
  RunbookAuthoringProposalReview,
  RunbookContextV1,
  RunbookExecutionRecord,
  RunbookExecutionSummaryRecord,
  RunbookExportArtifactV1,
  RunbookImportOptions,
  RunbookImportSummary,
  RunbookRecord,
  RunbookResultRecord,
  UpdateErrorSourceInput,
} from './contracts'
import { LLM_PROVIDER_META } from './llm-provider-meta'
import type { GeneralSettingsDto, SecurityPolicyDto } from '../types/api.types'
import type { McpServerRecord, McpServerSummary, McpToolDescriptor } from '@bitsentry-ce/core/features/mcp'
import type {
  DesktopMcpImportJsonOutcome,
  DesktopMcpProbeResult,
  DesktopMcpRefreshToolsResult,
  DiscoveredAgentMcpServer,
} from '../settings/mcp-servers-client'
import type { McpAccessState } from '../settings/mcp-access-client'

export type DesktopIpcInvoke = <T = unknown>(channel: string, payload?: unknown) => Promise<T>

type DesktopProviderConfig = {
  baseUrl: string
  hasApiKey: boolean
  model: string
  availableModels?: string[]
  isPrimary: boolean
  isSelectable: boolean
}

type DesktopLocalBridge = {
  llm: { getProviders: () => Promise<Record<string, DesktopProviderConfig>> }
  runbooks: {
    onExecutionEvent: (
      handler: (data: {
        resultId: string
        executionId: string
        incidentThreadId?: string | null
        execution: RunbookExecutionRecord
        step?: { index: number; record: unknown }
      }) => void,
    ) => () => void
    onChanged: (callback: () => void) => () => void
  }
  agent: {
    start: (input: AgentStartRequest) => Promise<{ sessionId: string }>
    send: (input: AgentSendRequest) => Promise<{ sessionId: string }>
    cancel: (sessionId: string) => Promise<void>
    updateQueue: (input: AgentQueueUpdateRequest) => Promise<void>
    restoreQueue: (incidentThreadId: string) => Promise<{ sessionId: string; snapshot: AgentSnapshotReply } | null>
    getStatus: (sessionId: string) => Promise<AgentSessionStatus | null>
    getSnapshot: (sessionId: string) => Promise<AgentSnapshotReply | null>
    listRunbookAuthoringProposals: (input: {
      sessionId?: string
      incidentThreadId?: string
    }) => Promise<RunbookAuthoringProposalReview[]>
    approveRunbookAuthoringProposal: (input: {
      sessionId?: string
      incidentThreadId?: string
      proposalId: string
      approvedOperationIds?: string[]
    }) => Promise<RunbookAuthoringProposalDecisionResult>
    rejectRunbookAuthoringProposal: (input: {
      sessionId?: string
      incidentThreadId?: string
      proposalId: string
      reason?: string
    }) => Promise<RunbookAuthoringProposalDecisionResult>
    requestRunbookAuthoringRevision: (input: {
      sessionId?: string
      incidentThreadId?: string
      proposalId: string
      requestedEdit: string
    }) => Promise<RunbookAuthoringProposalDecisionResult>
    restoreRunbookAuthoringProposal: (input: {
      sessionId?: string
      incidentThreadId?: string
      proposalId: string
    }) => Promise<RunbookAuthoringProposalDecisionResult>
    decideRunbookRun: (input: { approvalId: string; approved: boolean }) => Promise<void>
    decideMcpToolCall: (input: { approvalId: string; approved: boolean }) => Promise<{ output?: string; error?: string } | undefined>
    onEvent: (handler: (data: AgentEventPayload<AgentEvent>) => void) => () => void
  }
}

const desktopAuthSession: AuthSessionState = {
  user: {
    id: 1,
    email: 'local-operator@desktop',
    firstName: 'Local',
    lastName: 'Operator',
    role: { id: 1, name: 'operator' },
    status: { id: 1, name: 'active' },
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
    totpEnabled: false,
    passkeyEnabled: false,
  },
  isAuthenticated: true,
  isLoading: false,
}

let networkOnline = typeof navigator === 'undefined' ? true : navigator.onLine
let bridgeReachable = true
let connectionMonitorStarted = false
let connectionStatusIpcInvoke: DesktopIpcInvoke | null = null

const CONNECTION_EVENT_NAME = 'bitsentry:connection-status'

function getDesktopBridge(): DesktopLocalBridge {
  if (typeof window === 'undefined') throw new Error('Desktop bridge is unavailable outside the browser.')
  const bridge = (window as { bitsentry?: unknown }).bitsentry as DesktopLocalBridge | undefined
  if (bridge === undefined) throw new Error('Desktop bridge is unavailable.')
  return bridge
}

function dispatchConnectionEvent(): void {
  if (typeof window === 'undefined') return
  window.dispatchEvent(new CustomEvent(CONNECTION_EVENT_NAME, {
    detail: { online: getDesktopConnectionStatus(), networkOnline, bridgeReachable },
  }))
}

async function probeBridgeReachability(): Promise<void> {
  if (connectionStatusIpcInvoke === null) return
  try {
    await connectionStatusIpcInvoke('settings:getGeneral')
    if (!bridgeReachable) {
      bridgeReachable = true
      dispatchConnectionEvent()
    }
  } catch {
    if (bridgeReachable) {
      bridgeReachable = false
      dispatchConnectionEvent()
    }
  }
}

function ensureConnectionMonitor(ipcInvoke: DesktopIpcInvoke): void {
  connectionStatusIpcInvoke = ipcInvoke
  if (connectionMonitorStarted || typeof window === 'undefined') return
  connectionMonitorStarted = true

  window.addEventListener('online', () => {
    networkOnline = true
    dispatchConnectionEvent()
    void probeBridgeReachability()
  })
  window.addEventListener('offline', () => {
    networkOnline = false
    dispatchConnectionEvent()
  })
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') void probeBridgeReachability()
    })
  }
  void probeBridgeReachability()
  window.setInterval(() => {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
    void probeBridgeReachability()
  }, 30_000)
}

export function getDesktopConnectionStatus(): boolean {
  return networkOnline && bridgeReachable
}

function createClientId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  if (typeof crypto === 'undefined' || typeof crypto.getRandomValues !== 'function') {
    throw new Error('Secure random values are required to create a desktop client id')
  }
  const values = crypto.getRandomValues(new Uint32Array(2))
  return `${values[0].toString(36)}-${values[1].toString(36)}`
}

function toRunbookExecutionSummary(result: RunbookResultRecord): RunbookExecutionSummaryRecord {
  return {
    executionId: result.executionId ?? result.id,
    runbookId: result.runbookId,
    incidentThreadId: result.incidentThreadId ?? null,
    runbookTitle: result.runbookTitle,
    status: result.status,
    snapshotVersion: 0,
    startedAt: result.startedAt,
    completedAt: result.completedAt,
    completionReason: result.completionReason,
    stepCount: 0,
    completedStepCount: 0,
  }
}

const rejectDesktopLlmUpdate = () => Promise.reject(new Error('LLM provider updates are handled in desktop settings.'))

export function createDesktopLocalBitsentryServices({
  ipcInvoke,
}: {
  ipcInvoke: DesktopIpcInvoke
}): BitsentryServicePorts {
  ensureConnectionMonitor(ipcInvoke)
  const voidIpc = (channel: string, payload: unknown) => ipcInvoke(channel, payload).then(() => undefined)
  const bridgeAgent = () => getDesktopBridge().agent

  return {
    settings: {
      async getSystemSettings() {
        const response = await ipcInvoke<GeneralSettingsDto>('settings:getGeneral')
        return { ...response, systemTimezone: response.timezone }
      },
      getSecuritySettings: () => ipcInvoke<SecurityPolicyDto>('settings:getSecurity'),
      updateSystemSettings: (data) => ipcInvoke<GeneralSettingsDto>('settings:updateGeneral', { data, userId: 1 }),
      updateSecuritySettings: (data) => ipcInvoke<SecurityPolicyDto>('settings:updateSecurity', { data, userId: 1 }),
    },

    globalVariables: {
      list: () => ipcInvoke<GlobalVariable[]>('globals:list', {}),
      create: (input: GlobalVariableInput) => ipcInvoke<GlobalVariable>('globals:create', input),
      update: (id: string, patch: GlobalVariablePatch) =>
        ipcInvoke<GlobalVariable | null>('globals:update', { id, patch }),
      delete: (id: string) => ipcInvoke<{ deleted: boolean }>('globals:delete', { id }),
    },

    errorSources: {
      getAll: () => ipcInvoke<{ data: ErrorSourceRow[] }>('errorSources:getAll', {}).then((response) => response.data),
      create: (input: CreateErrorSourceInput) => ipcInvoke<ErrorSourceRow>('errorSources:create', input),
      update: (input: UpdateErrorSourceInput) => voidIpc('errorSources:update', input),
      delete: (id: string) => voidIpc('errorSources:delete', { id }),
      async sync(
        id: string,
        options: { logLevelThreshold: LogLevelThreshold; syncEnabled: boolean },
      ): Promise<ErrorSourceSyncResult> {
        await ipcInvoke('errorSources:update', { id, ...options })
        return ipcInvoke<ErrorSourceSyncResult>('errorSources:triggerSync', { id })
      },
    },

    connectors: {
      list: () => ipcInvoke<{ data: ConnectorDescriptor[] }>('connectors:list', {}).then((response) => response.data),
      get: (connectorId: string) => ipcInvoke<ConnectorDescriptor | null>('connectors:get', { connectorId }),
      listAvailable: () => ipcInvoke<{ indexUrl: string; data: AvailableConnector[] }>('connectors:listAvailable', {}),
      installFromIndex: (name: string) => ipcInvoke<ConnectorInstallSummary>('connectors:installFromIndex', { name }),
      installFromArtifact: (artifactBase64: string) =>
        ipcInvoke<ConnectorInstallSummary>('connectors:installFromArtifact', { artifactBase64 }),
      listDamaged: () => ipcInvoke<{ damaged: { id: string; reason: string }[] }>('connectors:list', {}).then((response) => response.damaged),
      removeDamaged: (connectorId: string) => voidIpc('connectors:removeDamaged', { connectorId }),
      selectResource: (resource: ConnectorResource, selected: boolean) =>
        voidIpc('connectors:selectResource', {
          threadId: resource.threadId,
          connectionId: resource.connectionId,
          resourceType: resource.resourceType,
          externalId: resource.externalId,
          selected,
        }),
      refreshResource: (input: LinkedResourceInput) =>
        voidIpc('connectors:refreshResource', {
          threadId: input.threadId,
          connectionId: input.connectionId,
          resourceType: input.resourceType,
          externalId: input.externalId,
        }),
      listResources: (threadId: string) => ipcInvoke<ConnectorResource[]>('connectors:listResources', { threadId }),
      renewOperation: (threadId: string, id: string) => voidIpc('connectors:renewOperation', { threadId, id }),
      reconcileOperation: (threadId: string, id: string, applied: boolean, confirmed: boolean, externalId?: string) =>
        voidIpc('connectors:reconcileOperation', { threadId, id, applied, confirmed, externalId }),
      listOperations: (threadId: string) => ipcInvoke<ConnectorOperation[]>('connectors:listOperations', { threadId }),
      approveOperation: (threadId: string, id: string, closeRequested: boolean) =>
        voidIpc('connectors:approveOperation', { threadId, id, closeRequested }),
      cancelOperation: (threadId: string, id: string) => voidIpc('connectors:cancelOperation', { threadId, id }),
      getCustomerReportIntake: (threadId: string) =>
        ipcInvoke<CustomerReportIntake | null>('connectors:getCustomerReportIntake', { threadId }),
      answerCustomerReportIntake: (input: CustomerReportIntakeAnswerInput) =>
        ipcInvoke<CustomerReportIntakeResult>('connectors:answerCustomerReportIntake', input),
      dismissCustomerReportIntake: (input: CustomerReportIntakeDismissInput) =>
        ipcInvoke<CustomerReportIntake>('connectors:dismissCustomerReportIntake', input),
      listConnections: () => ipcInvoke<ConnectorConnection[]>('connectors:listConnections', {}),
      saveConnection: (input: ConnectorConnectionInput) => voidIpc('connectors:saveConnection', input),
      removeConnection: (id: string) => voidIpc('connectors:removeConnection', { id }),
      getStoredAuth: (connectorId: string) => ipcInvoke<JsonObject>('connectors:getStoredAuth', { connectorId }),
      updateStoredAuth: (connectorId: string, auth: JsonObject) =>
        ipcInvoke<JsonObject>('connectors:updateStoredAuth', { connectorId, auth }),
      clearStoredAuth: (connectorId: string) => voidIpc('connectors:clearStoredAuth', { connectorId }),
      execute: (input: { connectorId: string; actionId: string; auth?: JsonObject; input?: JsonObject }) =>
        ipcInvoke<ConnectorActionExecutionResult>('connectors:execute', input),
    },

    mcpServers: {
      list: () => ipcInvoke<McpServerSummary[]>('mcpServers:list', {}),
      get: (id) => ipcInvoke<McpServerRecord | null>('mcpServers:get', { id }),
      create: (input) => ipcInvoke<McpServerRecord>('mcpServers:create', input),
      update: ({ id }, data) => ipcInvoke<McpServerRecord>('mcpServers:update', { id, data }),
      delete: (id) => ipcInvoke<{ deleted: boolean }>('mcpServers:delete', { id }),
      toggleEnabled: (id, enabled) => ipcInvoke<McpServerRecord>('mcpServers:toggleEnabled', { id, enabled }),
      probe: (id) => ipcInvoke<DesktopMcpProbeResult>('mcpServers:probe', { id }),
      refreshTools: (id) => ipcInvoke<DesktopMcpRefreshToolsResult>('mcpServers:refreshTools', { id }),
      listTools: (id) => ipcInvoke<McpToolDescriptor[]>('mcpServers:listTools', { id }),
      importJson: (input) => ipcInvoke<DesktopMcpImportJsonOutcome>('mcpServers:importJson', input),
      discoverAgentServers: () => ipcInvoke<DiscoveredAgentMcpServer[]>('mcpServers:discoverAgentServers', {}),
      oauth: {
        start: (id) => ipcInvoke<{ authorizationUrl: string; loopbackSupported: boolean }>('mcpServers:startOAuth', { id }),
        complete: (id, callbackUrl) => ipcInvoke<{ signedInAt: string }>('mcpServers:completeOAuth', { id, callbackUrl }),
        signOut: (id) => ipcInvoke<{ signedOut: boolean }>('mcpServers:signOutOAuth', { id }),
      },
    },
    mcpAccess: {
      get: () => ipcInvoke<McpAccessState>('mcpAccess:get', {}),
      createKey: (name) => ipcInvoke<{ key: string }>('mcpAccess:createKey', { name }),
      deleteKey: async (id) => { await ipcInvoke('mcpAccess:deleteKey', { id }) },
      changePort: async () => { await ipcInvoke('mcpAccess:changePort', {}) },
    },

    llmProviders: {
      async listProviders(): Promise<LLMProviderListResponse> {
        const providers = await getDesktopBridge().llm.getProviders()
        const apiProviders = Object.entries(providers).map(([providerKey, config]) => {
          const meta = LLM_PROVIDER_META.get(providerKey)
          return {
            id: providerKey,
            providerKey: providerKey as LLMProviderDto['providerKey'],
            displayName: meta?.displayName ?? providerKey,
            providerType: meta?.providerType ?? 'third_party',
            baseUrl: config.baseUrl,
            hasApiKey: config.hasApiKey,
            isConfigured: config.hasApiKey,
            model: config.model.length > 0 ? config.model : null,
            availableModels: Array.isArray(config.availableModels) ? config.availableModels : [],
            isPrimary: config.isPrimary,
            isSelectable: config.isSelectable,
            lastTestedAt: null,
            testStatus: null,
            createdAt: new Date(0).toISOString(),
            updatedAt: new Date(0).toISOString(),
          }
        })
        return { providers: apiProviders, enabledProviderKeys: apiProviders.map((provider) => provider.providerKey) }
      },
      saveProvider: rejectDesktopLlmUpdate,
      setPrimaryProvider: rejectDesktopLlmUpdate,
      listModels: rejectDesktopLlmUpdate,
      testConnection: rejectDesktopLlmUpdate,
      deleteProvider: rejectDesktopLlmUpdate,
    },

    runbooks: {
      list: () => ipcInvoke<RunbookRecord[]>('runbooks:list', {}),
      get: (id: string) => ipcInvoke<RunbookRecord | null>('runbooks:get', { id }),
      async create(input: {
        id?: string
        title?: string
        description?: string
        actions?: Omit<RunbookActionRecord, 'id'>[]
        idleTimeout?: number
      }) {
        const created = await ipcInvoke<RunbookRecord>('runbooks:create', {
          id: input.id ?? createClientId(),
          title: input.title ?? 'Untitled runbook',
          description: input.description ?? '',
          idleTimeout: input.idleTimeout,
        })
        if (input.actions === undefined || input.actions.length === 0) return created
        return (await this.updateActions(created.id, input.actions)) ?? created
      },
      updateMetadata: (id, metadata) => ipcInvoke<RunbookRecord>('runbooks:updateMeta', { id, ...metadata }),
      updateActions: (id, actions) => ipcInvoke<RunbookRecord>('runbooks:updateActions', { runbookId: id, actions }),
      saveAction: (id: string, action: RunbookActionRecord, sortOrder?: number) =>
        ipcInvoke<RunbookRecord>('runbooks:saveAction', {
          runbookId: id,
          action: sortOrder === undefined ? action : { ...action, sortOrder },
        }),
      deleteAction: (id: string, actionId: string) =>
        ipcInvoke<RunbookRecord>('runbooks:deleteAction', { runbookId: id, actionId }),
      reorderActions: (id: string, actionIdsInOrder: string[]) =>
        ipcInvoke<RunbookRecord>('runbooks:reorderActions', { runbookId: id, actionIdsInOrder }),
      delete: (id: string) => ipcInvoke('runbooks:delete', { id }).then(() => ({ deleted: true })),
      exportContext: (id: string) => ipcInvoke<RunbookContextV1>('runbooks:exportContext', { id }),
      exportRunbooks: (input: { ids: string[]; includeGlobals?: boolean }) =>
        ipcInvoke<RunbookExportArtifactV1>('runbooks:export', input),
      importRunbooks: (input: { artifact: RunbookExportArtifactV1; options?: RunbookImportOptions }) =>
        ipcInvoke<RunbookImportSummary>('runbooks:import', input),
      listTelemetryNeeds: () => Promise.resolve([]),
      execute: (input) => ipcInvoke<{ executionId: string; resultId: string }>('runbooks:execute', input),
      continueDiagnosis: () =>
        Promise.reject(new Error('Continuing diagnosis runbooks is not available in desktop local mode.')),
      getExecution: (executionId: string) =>
        ipcInvoke<RunbookExecutionRecord | null>('runbooks:getExecution', { executionId }),
      listExecutions(filters = {}) {
        const results = getRunbookResultHistory().results as RunbookResultRecord[]
        const filtered = results
          .filter(
            (result) =>
              (filters.status === undefined || result.status === filters.status) &&
              (filters.runbookId === undefined || result.runbookId === filters.runbookId),
          )
          .sort((left, right) => new Date(right.startedAt).getTime() - new Date(left.startedAt).getTime())
        const offset = filters.offset ?? 0
        const limit = filters.limit ?? 50
        return Promise.resolve({
          executions: filtered.slice(offset, offset + limit).map(toRunbookExecutionSummary),
          total: filtered.length,
          hasMore: offset + limit < filtered.length,
        })
      },
      listTelemetryActivity(filters = {}) {
        return this.listExecutions(filters)
      },
      getLinkedTelemetryExecution: () => Promise.resolve(null),
      cancelExecution: (executionId: string) =>
        ipcInvoke('runbooks:cancelExecution', { executionId }).then(() => ({ cancelled: true })),
      onExecutionEvent: (handler) => subscribeToFullExecutions(
        (onEvent) => getDesktopBridge().runbooks.onExecutionEvent(onEvent),
        (executionId) => ipcInvoke<RunbookExecutionRecord | null>('runbooks:getExecution', { executionId }),
        handler,
      ),
      onChanged: (handler) => getDesktopBridge().runbooks.onChanged(handler),
    },

    agent: {
      start: (input) => bridgeAgent().start(input),
      send: (input) => bridgeAgent().send(input),
      cancel: (sessionId) => bridgeAgent().cancel(sessionId),
      updateQueue: (input) => bridgeAgent().updateQueue(input),
      restoreQueue: (incidentThreadId) => bridgeAgent().restoreQueue(incidentThreadId),
      getStatus: (sessionId) => bridgeAgent().getStatus(sessionId),
      getSnapshot: (sessionId) => bridgeAgent().getSnapshot(sessionId),
      listRunbookAuthoringProposals: (input) => bridgeAgent().listRunbookAuthoringProposals(input),
      approveRunbookAuthoringProposal: (input) => bridgeAgent().approveRunbookAuthoringProposal(input),
      rejectRunbookAuthoringProposal: (input) => bridgeAgent().rejectRunbookAuthoringProposal(input),
      requestRunbookAuthoringRevision: (input) => bridgeAgent().requestRunbookAuthoringRevision(input),
      restoreRunbookAuthoringProposal: (input) => bridgeAgent().restoreRunbookAuthoringProposal(input),
      decideRunbookRun: (input) => bridgeAgent().decideRunbookRun(input),
      decideMcpToolCall: (input) => bridgeAgent().decideMcpToolCall(input),
      onEvent: (handler) => bridgeAgent().onEvent(handler),
    },

    runtime: {
      getAuthSession: () => desktopAuthSession,
      logout() {},
      navigate: (path: string) => { window.location.assign(path) },
      getConnectionStatus: () => getDesktopConnectionStatus(),
    },
  }
}
