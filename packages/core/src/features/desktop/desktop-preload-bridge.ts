import type { JsonInputObject, JsonObject } from "../../shared/json";
import type { DesktopIpcResult } from './desktop-ipc-dispatcher'
import type { OAuthCallbackPayload } from '../error-sources/desktop-oauth-callback'
import { createAgentUsagePreloadBridge } from '../agent-usage/create-agent-usage-preload-bridge'
const ELECTRON_TRPC_CHANNEL = 'electron-trpc'

type NativeDialogFilter = {
  name: string
  extensions: string[]
}

type AgentSnapshot = JsonObject | null
type DesktopLocalProviderKey = 'claude_code' | 'codex' | 'opencode' | 'antigravity'
type DesktopRemoteProviderKey =
  | 'groq'
  | 'kilocode'
  | 'openai'
  | 'anthropic'
  | 'gemini'
  | 'openrouter'
type AgentProviderKey = DesktopLocalProviderKey | DesktopRemoteProviderKey
type AgentLlmSelection = {
  providerKey?: AgentProviderKey
  model?: string
  thinkingEnabled?: boolean
}

type UpdaterStatus =
  | 'disabled'
  | 'idle'
  | 'checking'
  | 'available'
  | 'downloading'
  | 'downloaded'
  | 'installing'
  | 'error'

type UpdaterDisabledReasonCode =
  | 'not-packaged'
  | 'smoke-test'
  | 'unsupported-feed'

interface UpdaterState {
  status: UpdaterStatus
  appVersion: string
  availableVersion: string | null
  downloadedVersion: string | null
  downloadPercent: number | null
  checkedAt: string | null
  message: string | null
  disabledReasonCode: UpdaterDisabledReasonCode | null
}

type IpcListener = (event: unknown, payload: unknown) => void

type IncidentThreadMetadata = {
  id: string
  title: string
  createdAt: string
  prompt: string
  state: string
  sessionId?: string
  archived?: boolean
  archivedAt?: string
  lastMessagePreview?: string | null
}

/** Only the fields present are written; `archivedAt: null` unarchives. */
type IncidentThreadPatch = { id: string } & Partial<Omit<IncidentThreadMetadata, 'id' | 'archivedAt' | 'sessionId'>> & {
  archivedAt?: string | null
  sessionId?: string | null
}

type LlmProviderMap = Record<
  string,
  {
    hasApiKey: boolean
    baseUrl: string
    model: string
    availableModels: string[]
    isSelectable: boolean
    isPrimary: boolean
  }
>

type LocalLlmSettings = {
  claudeCode: { enabled: boolean; binaryPath: string; lastProbe?: unknown }
  codex: { enabled: boolean; binaryPath: string; codexArgs?: string[]; lastProbe?: unknown }
  opencode: { enabled: boolean; binaryPath: string; opencodeArgs?: string[]; lastProbe?: unknown }
  antigravity: { enabled: boolean; binaryPath: string; lastProbe?: unknown }
}

type LocalLlmProbeResult = {
  installed: boolean
  version: string | null
  auth: { status: 'authenticated' | 'unauthenticated' | 'unknown' }
  status: 'ready' | 'error' | 'warning'
  errorKind?: string
  message?: string
  replacementPath?: string
}

type LocalLlmDoctorResult = {
  provider: string
  binaryPath: string
  probe: unknown
  resolvedPath?: string
  stderrTail?: string
}

type AgentImageAttachment = {
  id: string
  type: 'image'
  name: string
  mimeType: string
  sizeBytes: number
  dataUrl: string
}

type AgentRunbookContext = {
  id: string
  title: string
  description: string
  actions: Array<{
    id: string
    type: string
    title: string
    command?: string
    prompt?: string
    url?: string
    method?: string
    query?: string
    body?: string
  }>
}

type AgentProposalTarget = {
  sessionId?: string
  incidentThreadId?: string
  proposalId: string
}

type AnalyticsContext = {
  installationId: string | null
  telemetryEnabled: boolean
  shouldCaptureFirstRun: boolean
  product: string
  appVersion: string
  releaseChannel: string
  platform: string
}

export interface DesktopPreloadBridgePort {
  platform: string
  versions: {
    electron: string
    chrome: string
    node: string
  }
  invoke<T = DesktopIpcResult>(channel: string, ...args: unknown[]): Promise<T>
  on(channel: string, listener: IpcListener): void
  removeListener(channel: string, listener: IpcListener): void
  send(channel: string, payload: unknown): void
  exposeInMainWorld(name: string, value: unknown): void
}

export interface CreateDesktopBitsentryApiOptions {
  bridge: DesktopPreloadBridgePort
  managedLlm: boolean
  /** Compatibility input retained for Pro callers pinned to the prior bridge contract. */
  agentProviderMode?: "local" | "remote"
}

function createSubscription<T>(
  bridge: DesktopPreloadBridgePort,
  channel: string,
  callback: (payload: T) => void,
  parsePayload: (payload: unknown) => T = (payload) => payload as T,
): () => void {
  const listener: IpcListener = (_event, payload) => {
    callback(parsePayload(payload))
  }
  bridge.on(channel, listener)
  return () => {
    bridge.removeListener(channel, listener)
  }
}

function createCommonLlmBridge(bridge: DesktopPreloadBridgePort) {
  return {
    getProviders: () => bridge.invoke<LlmProviderMap>('bitsentry:llm:getProviders'),
    saveProvider: (providerKey: string, config: JsonObject) =>
      bridge.invoke<{ ok: boolean }>('bitsentry:llm:saveProvider', providerKey, config),
    local: {
      getSettings: () => bridge.invoke<LocalLlmSettings>('bitsentry:llm:local:getSettings'),
      saveSettings: (patch: JsonInputObject) =>
        bridge.invoke<LocalLlmSettings>('bitsentry:llm:local:saveSettings', patch),
      probe: (provider: DesktopLocalProviderKey) =>
        bridge.invoke<LocalLlmProbeResult>('bitsentry:llm:local:probe', provider),
      detectBinary: (provider: DesktopLocalProviderKey, preferredBinaryPath?: string) =>
        bridge.invoke<string | null>('bitsentry:llm:local:detectBinary', provider, preferredBinaryPath),
      listModels: (provider: DesktopLocalProviderKey) =>
        bridge.invoke<string[]>('bitsentry:llm:local:listModels', provider),
      doctor: (provider: DesktopLocalProviderKey) =>
        bridge.invoke<LocalLlmDoctorResult>('bitsentry:llm:local:doctor', provider),
    },
  }
}

function createManagedLlmBridge(bridge: DesktopPreloadBridgePort) {
  return {
    listModels: (providerKey: string, config: { apiKey?: string; baseUrl?: string }) =>
      bridge.invoke<{ providerKey: string; models: string[]; count: number; fetchedAt: string }>(
        'bitsentry:llm:listModels',
        providerKey,
        config,
      ),
    ping: (
      providerKey: string,
      config: { apiKey?: string; baseUrl?: string; model?: string; requestId?: string },
    ) =>
      bridge.invoke<{ ok: boolean; message: string; latencyMs: number; responseText: string; requestId: string }>(
        'bitsentry:llm:ping',
        providerKey,
        config,
      ),
    onPingProgress: (
      callback: (event: {
        requestId: string
        providerKey: string
        level: 'info' | 'chunk' | 'error' | 'done'
        message: string
        at: string
      }) => void,
    ): (() => void) => createSubscription(bridge, 'bitsentry:llm:ping:progress', callback),
    clearAllCredentials: () => bridge.invoke<{ ok: boolean }>('bitsentry:llm:clearAllCredentials'),
  }
}

function createAgentBridge(bridge: DesktopPreloadBridgePort) {
  return {
    start: async (input: {
      prompt: string
      timeoutMs?: number
      attachments?: AgentImageAttachment[]
      llm?: AgentLlmSelection
      runbookContext?: AgentRunbookContext
    }) => bridge.invoke<{ sessionId: string }>('agent:start', input),
    send: async (input: {
      message: string
      sessionId?: string
      attachments?: AgentImageAttachment[]
      llm?: AgentLlmSelection
      runbookContext?: AgentRunbookContext
    }) => bridge.invoke<{ sessionId: string }>('agent:send', input),
    cancel: async (sessionId: string): Promise<void> => {
      await bridge.invoke('agent:cancel', { sessionId })
    },
    restoreQueue: async (incidentThreadId: string) =>
      bridge.invoke<{ sessionId: string; snapshot: AgentSnapshot } | null>('agent:restoreQueue', { incidentThreadId }),
    updateQueue: async (
      input: { sessionId: string; action: 'edit' | 'remove' | 'reorder' | 'steer' | 'resume' } & JsonObject,
    ): Promise<void> => {
      await bridge.invoke('agent:updateQueue', input)
    },
    getStatus: async (sessionId: string) =>
      bridge.invoke<{
        sessionId: string
        state: string
        startedAt: string
        currentToolCallId: string | null
      } | null>('agent:getStatus', { sessionId }),
    getSnapshot: async (sessionId: string) =>
      bridge.invoke<AgentSnapshot>('agent:getSnapshot', { sessionId }),
    listRunbookAuthoringProposals: async (input: { sessionId?: string; incidentThreadId?: string }) =>
      bridge.invoke<JsonObject[]>('agent:listRunbookAuthoringProposals', input),
    approveRunbookAuthoringProposal: async (input: AgentProposalTarget & { approvedOperationIds?: string[] }) =>
      bridge.invoke<JsonObject>('agent:approveRunbookAuthoringProposal', input),
    rejectRunbookAuthoringProposal: async (input: AgentProposalTarget & { reason?: string }) =>
      bridge.invoke<JsonObject>('agent:rejectRunbookAuthoringProposal', input),
    requestRunbookAuthoringRevision: async (input: AgentProposalTarget & { requestedEdit: string }) =>
      bridge.invoke<JsonObject>('agent:requestRunbookAuthoringRevision', input),
    restoreRunbookAuthoringProposal: async (input: AgentProposalTarget) =>
      bridge.invoke<JsonObject>('agent:restoreRunbookAuthoringProposal', input),
    decideRunbookRun: async (input: { approvalId: string; approved: boolean }): Promise<void> => {
      await bridge.invoke('agent:decideRunbookRun', input)
    },
    decideMcpToolCall: async (input: { approvalId: string; approved: boolean }): Promise<{ output?: string; error?: string } | undefined> =>
      bridge.invoke<{ output?: string; error?: string } | undefined>('agent:decideMcpToolCall', input),
    onEvent: (
      callback: (event:
        | {
            sessionId: string
            kind: 'snapshot'
            event: JsonObject & { type: string; timestamp: string }
            snapshot?: JsonObject
          }
        | (JsonObject & { sessionId: string; kind: 'message' })) => void,
    ): (() => void) => createSubscription(bridge, 'bitsentry:agent:event', callback),
  }
}

export function createDesktopBitsentryApi({
  bridge,
  managedLlm,
}: CreateDesktopBitsentryApiOptions) {
  const llm = createCommonLlmBridge(bridge)
  if (managedLlm) {
    Object.assign(llm, createManagedLlmBridge(bridge))
  }

  return {
    platform: {
      os: bridge.platform,
      getVersions: () => ({
        electron: bridge.versions.electron,
        chrome: bridge.versions.chrome,
        node: bridge.versions.node,
      }),
    },
    llm,
    sentry: {
      isEnabled: () => bridge.invoke<boolean>('bitsentry:sentry:isEnabled'),
      setEnabled: (enabled: boolean) => bridge.invoke<{ ok: boolean }>('bitsentry:sentry:setEnabled', enabled),
      rendererShouldInit: () => bridge.invoke<boolean>('bitsentry:sentry:rendererShouldInit'),
    },
    analytics: {
      getContext: () => bridge.invoke<AnalyticsContext>('bitsentry:analytics:getContext'),
      markFirstRunCaptured: () => bridge.invoke<{ ok: boolean }>('bitsentry:analytics:markFirstRunCaptured'),
    },
    telemetry: {
      getStatus: () => bridge.invoke<{ enabled: boolean; canDisable: boolean }>('bitsentry:telemetry:getStatus'),
      setEnabled: (enabled: boolean) => bridge.invoke<{ ok: boolean }>('bitsentry:telemetry:setEnabled', enabled),
    },
    database: {
      reset: () => bridge.invoke<{ ok: boolean }>('bitsentry:database:reset'),
    },
    dialog: {
      showSaveDialog: (
        input?: {
          defaultPath?: string
          defaultFileName?: string
          filters?: NativeDialogFilter[]
          trustScope?: 'runbooks-export'
        },
      ) => bridge.invoke<{ filePath: string | null; canceled: boolean }>('dialog:showSaveDialog', input ?? {}),
      showOpenDialog: (
        input?: {
          defaultPath?: string
          filters?: NativeDialogFilter[]
          properties?: string[]
          trustScope?: 'runbooks-import'
        },
      ) => bridge.invoke<{ filePaths: string[]; canceled: boolean }>('dialog:showOpenDialog', input ?? {}),
    },
    oauth: {
      onCallback: (callback: (payload: OAuthCallbackPayload) => void): (() => void) =>
        createSubscription(bridge, 'bitsentry:oauth:callback', callback),
    },
    agent: createAgentBridge(bridge),
    ...createAgentUsagePreloadBridge(bridge),
    runbooks: {
      execute: async (input: {
        runbookId: string
        parameterValues?: Record<string, string>
        incidentThreadId?: string
        triggerContext?: {
          entrypoint: 'runbooks' | 'incident_detail' | 'incident_workspace' | 'diagnosis'
          needId?: string
          needLabel?: string
          sourceId?: string
          sourceName?: string
          sourceType?: string
          incidentThreadId?: string
        }
      }) => bridge.invoke<{ executionId: string; resultId: string }>('runbooks:execute', input),
      getExecution: async (executionId: string) =>
        bridge.invoke<JsonObject | null>('runbooks:getExecution', { executionId }),
      cancelExecution: async (executionId: string): Promise<void> => {
        await bridge.invoke('runbooks:cancelExecution', { executionId })
      },
      onExecutionEvent: (
        callback: (event: {
          resultId: string
          executionId: string
          incidentThreadId?: string | null
          execution: JsonObject
          step?: { index: number; record: unknown }
        }) => void,
      ): (() => void) => createSubscription(bridge, 'bitsentry:runbooks:execution', callback),
      onChanged: (callback: () => void): (() => void) =>
        createSubscription(bridge, 'bitsentry:runbooks:changed', () => callback()),
    },
    incidents: {
      list: async () => bridge.invoke<IncidentThreadMetadata[]>('incidents:list', {}),
      getThreadMessages: async (threadId: string, before?: number) =>
        bridge.invoke<{ messages: unknown[]; before: number | null }>(
          'incidents:getThreadMessages',
          before === undefined ? { threadId } : { threadId, before },
        ),
      saveThread: async (thread: IncidentThreadPatch) =>
        bridge.invoke<{ ok: true }>('incidents:saveThread', { thread }),
      appendThreadMessages: async (threadId: string, messages: unknown[]) =>
        bridge.invoke<{ ok: true }>('incidents:appendThreadMessages', { threadId, messages }),
      onChanged: (callback: (change: { id: string; sessionId: string } & Partial<IncidentThreadMetadata>) => void): (() => void) =>
        createSubscription(bridge, 'bitsentry:incidents:changed', callback),
    },
    updater: {
      getState: () => bridge.invoke<UpdaterState>('bitsentry:updater:getState'),
      check: () => bridge.invoke<UpdaterState>('bitsentry:updater:check'),
      download: () => bridge.invoke<{ accepted: boolean }>('bitsentry:updater:download'),
      install: () => bridge.invoke<{ accepted: boolean }>('bitsentry:updater:install'),
      onState: (callback: (state: UpdaterState) => void): (() => void) =>
        createSubscription(bridge, 'bitsentry:updater:state', callback),
    },
  }
}

export type DesktopBitsentryApi = ReturnType<typeof createDesktopBitsentryApi>

function exposeElectronTRPCBridge(bridge: DesktopPreloadBridgePort): void {
  bridge.exposeInMainWorld('electronTRPC', {
    sendMessage: (operation: unknown) => {
      bridge.send(ELECTRON_TRPC_CHANNEL, operation)
    },
    onMessage: (callback: (args: unknown) => void) => {
      bridge.on(ELECTRON_TRPC_CHANNEL, (_event, args) => {
        callback(args)
      })
    },
  })
}

function safeExpose(name: string, expose: () => void): void {
  try {
    expose()
  } catch (error) {
    console.error(`[preload] Failed to expose ${name}:`, error)
  }
}

export function exposeDesktopPreload(
  bridge: DesktopPreloadBridgePort,
  bitsentryApi: DesktopBitsentryApi,
): void {
  safeExpose('electronTRPC', () => {
    exposeElectronTRPCBridge(bridge)
  })

  safeExpose('bitsentry', () => {
    bridge.exposeInMainWorld('bitsentry', bitsentryApi)
  })
}
