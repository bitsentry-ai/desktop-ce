import { createDesktopConnectorStorage } from '@bitsentry-ce/desktop-cli/runtime/sqlite-connector-storage'
import { initSentryIfEnabled, closeSentry, setSentryEnabled, isSentryEnabled, hasSentryDsn, captureException } from '@bitsentry-ce/desktop-cli/runtime/desktop-sentry'
import {
  getDesktopAnalyticsContext,
  markDesktopFirstRunCaptured,
} from '@bitsentry-ce/desktop-cli/runtime/desktop-posthog'
import { getTelemetryStatus, setTelemetryEnabled } from '@bitsentry-ce/core/features/analytics'
import path from 'path'
import { appendFileSync, readFileSync } from 'fs'
import { randomUUID } from 'crypto'
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  safeStorage,
  session,
  shell,
  type BrowserWindowConstructorOptions,
} from 'electron'
import { createIPCHandler } from 'electron-trpc/main'
import log from 'electron-log'
import MenuBuilder from './menu'
import { DesktopIpcDispatcher, createDesktopTrpcRouter } from '@bitsentry-ce/core/features/desktop/desktop-ipc'
import { getCatalogModel } from '@bitsentry-ce/core/features/llm/modelCatalog'
import {
  createDesktopElectronShell,
  createDesktopMainWindow,
  formatDesktopStartupError,
  writeDesktopStartupDiagnosticsArtifact,
} from '@bitsentry-ce/core/features/desktop/desktop-electron-shell'
import { getDesktopEditionIdentity } from '@bitsentry-ce/core/features/desktop/desktop-edition-identity'
import {
  buildDesktopLocalProviderRecords,
  getDesktopLocalPrimaryProviderKey,
  isDesktopLocalAiProviderKey,
  saveDesktopProviderSettings,
} from '@bitsentry-ce/core/features/desktop/desktop-llm-provider-settings'
import { DesktopGlobalVariablesService } from '@bitsentry-ce/core/features/runbooks'
import { createDesktopRunbookGateway } from '@bitsentry-ce/core/features/runbooks'
import '../../storage/database/seeding'
import {
  initializeDatabase,
  closeDatabase,
  resetDatabase,
} from '@bitsentry-ce/desktop-cli/runtime/database-index'
import { composeServices } from '../compose-services'
import type { DesktopServices } from '../compose-services'
import { validateIpcPayload } from '../ipc/schemas'
import { createDesktopSettingsHandlers } from '@bitsentry-ce/core/features/settings'
import {
  createDesktopNodeConnectorRuntimeService,
  createDesktopConnectorHandlers,
} from '@bitsentry-ce/core/features/connectors/node'
import { createDesktopYamlRunbookHandlers as createRunbookHandlers } from '@bitsentry-ce/core/features/runbooks/create-desktop-yaml-runbook-handlers'
import { createDesktopStateHandlers, loadIncidentThreadMessages, saveIncidentThreadMessages } from '@bitsentry-ce/core/features/desktop-state/desktop-state.handlers'
import {
  approveRunbookExportPath,
  approveRunbookImportPaths,
} from '@bitsentry-ce/core/features/runbooks/desktop-trusted-runbook-paths'
import {
  createDesktopDialogHandlers,
} from '@bitsentry-ce/core/features/runbooks/create-desktop-dialog-handlers'
import {
  createDesktopAgentHandlers as createAgentHandlers,
  createDesktopAgentService,
} from '@bitsentry-ce/coding-agents/agent.handlers'
import { createDesktopMcpAccess, type DesktopMcpAccess } from '@bitsentry-ce/coding-agents/createDesktopMcpAccess'
import { createDesktopMcpHandlers } from '@bitsentry-ce/coding-agents/createDesktopMcpHandlers'
import { ExternalMcpGatewayService } from '@bitsentry-ce/coding-agents/mcp'
import { createDesktopAgentLlmAdapter } from '@bitsentry-ce/coding-agents/agent-llm-adapter.service'
import {
  registerCodingAgentsHandlers,
  unregisterCodingAgentsHandlers,
} from '@bitsentry-ce/coding-agents/coding-agents.handlers'
import {
  registerAgentUsageHandlers,
  unregisterAgentUsageHandlers,
} from '@bitsentry-ce/coding-agents/usage/agent-usage.handlers'
import { createDesktopAgentUsage, type DesktopAgentUsage } from '@bitsentry-ce/coding-agents/usage/createDesktopAgentUsage'
import type { LocalAiProviderKey } from '@bitsentry-ce/coding-agents'
import { ExternalSourceRunbookQueryService } from '@bitsentry-ce/core/features/error-sources'
import { SqliteRunbookResultStore } from '@bitsentry-ce/core/features/runbooks/desktop-runbook-result.store'
import { SqliteRunbookAuthoringProposalStore } from '@bitsentry-ce/core/features/runbooks'
import { SqliteAgentQueueStore } from '@bitsentry-ce/core/features/agent-runtime'
import { setSshControlBaseDirectory } from '@bitsentry-ce/core/features/agent-runtime/capabilities/ssh-journal-query.capability'
import { SqliteErrorSourcesRepositoryAdapter } from '@bitsentry-ce/core/features/error-sources/desktop-sqlite-error-sources.adapter'
import { createDesktopErrorSourcesHandlers, stopDesktopErrorSourcesSyncScheduler } from '@bitsentry-ce/core/features/error-sources/desktop-error-sources.handlers'
import { AgentRuntimeService } from '@bitsentry-ce/desktop-cli/runtime/desktop-agent-runtime'
import { RunbookExecutionService } from '../../../features/runbooks/services/runbook-execution.service'
import { CodingAgentsProviderService } from '@bitsentry-ce/desktop-cli/runtime/desktop-coding-agents'
import { DesktopRunbookStore as RunbookStore } from '@bitsentry-ce/core/features/runbooks/desktop-runbook.store'
import { OauthManagerService } from '../../../features/error-sources/services/oauth-manager.service'
import {
  DESKTOP_PROTOCOL_SCHEME,
  OAUTH_CALLBACK_CHANNEL,
  extractDeepLinkFromArgv,
  parseOAuthCallbackUrl,
  type OAuthCallbackPayload,
} from './oauth-callback'
import { getAutoUpdaterEnablement } from '@bitsentry-ce/core/features/updater/desktop-updater-policy'
import { startAutoUpdater } from '@bitsentry-ce/desktop-cli/runtime/desktop-updater'
import { LocalConnectorCredentialsStore } from '@bitsentry-ce/desktop-cli/runtime/connector-credentials-store'
import { LocalMcpCredentialsStore } from '@bitsentry-ce/desktop-cli/runtime/mcp-credentials-store'
import { SqliteMcpServerRepository } from '@bitsentry-ce/desktop-cli/runtime/sqlite-mcp-server-repository'
import { getRuntimeUserDataPath } from '@bitsentry-ce/desktop-cli/runtime/runtime-paths'
import { ErrorSourceCredentialsStore, migrateLegacySqliteErrorSourceCredentials } from './error-source-credentials-store'
import { LocalRunbookExecutionHost } from '@bitsentry-ce/desktop-cli/runtime/local-runbook-execution-host'
import { DesktopShutdownCoordinator } from './shutdown-coordinator'
import { formatDesktopStartupFingerprint } from './format-desktop-startup-fingerprint'

type UpdaterController = ReturnType<typeof startAutoUpdater> | null
type LocalAiProviderService = InstanceType<typeof CodingAgentsProviderService>

let services: DesktopServices | null = null
let agentRuntime: ReturnType<typeof createDesktopAgentService> | null = null
let runbookExecutionService: RunbookExecutionService | null = null
let mcpGateway: ExternalMcpGatewayService | null = null
let mcpAccess: DesktopMcpAccess | null = null
let localRunbookExecutionHost: LocalRunbookExecutionHost | null = null
let localAiProvider: LocalAiProviderService | null = null
let agentUsage: DesktopAgentUsage | null = null
let updaterController: UpdaterController = null

const isDebug =
  process.env.NODE_ENV === 'development' || process.env.DEBUG_PROD === 'true'
const desktopEditionIdentity = getDesktopEditionIdentity('ce')
const APP_NAME = desktopEditionIdentity.productName
const APP_DATA_NAME = desktopEditionIdentity.appDataName
const SPLASH_TITLE = 'BitSentry'
const isSmokeTest = process.env.BITSENTRY_DESKTOP_SMOKE_TEST === '1'
const SMOKE_TEST_READY_MARKER = '[smoke] desktop-ready'
const SMOKE_RUNBOOK_COMPLETE_MARKER = '[smoke] runbook-completed'
const isRunbookSmokeScenario = process.env.BITSENTRY_DESKTOP_SMOKE_SCENARIO === 'runbook'
const smokeMarkerFilePath = process.env.BITSENTRY_DESKTOP_SMOKE_MARKER_FILE
const buildGitSha = process.env.BITSENTRY_BUILD_GIT_SHA ?? 'unknown'
// electron-log fixes its file path on the first log line, using Electron's
// mutable app name. Pin it before that line: the first line is logged before
// app.setName runs, so packaged builds would otherwise log to the dev folder.
// This changes only the log folder; userData stays where it is.
log.transports.file.setAppName(isDebug ? '@bitsentry-ce/desktop' : APP_DATA_NAME)
if (isDebug) {
  log.transports.file.level = 'info'
}
log.transports.console.level = false
if (isDebug) {
  log.transports.console.level = 'info'
} else if (isSmokeTest) {
  log.transports.console.level = 'warn'
}
// Agent runtime will be created after services are initialized

class DesktopBrowserWindow extends BrowserWindow {
  constructor(options?: unknown) {
    super(options as BrowserWindowConstructorOptions | undefined)
  }
}

const pendingOAuthCallbacks: OAuthCallbackPayload[] = []
const RUNBOOKS_CHANGED_EVENT_CHANNEL = 'bitsentry:runbooks:changed'
let rendererReadyForEvents = false
let rendererReadyPromise: Promise<void> | null = null
let resolveRendererReady: (() => void) | null = null
if (app.isPackaged) delete process.env.ELECTRON_RENDERER_URL
const desktopShell = createDesktopElectronShell({
  app,
  appName: APP_NAME,
  splashTitle: SPLASH_TITLE,
  browserWindow: DesktopBrowserWindow,
  readTextFile: (filePath) => readFileSync(filePath).toString('base64'),
  resolveResourcesPath: () => process.resourcesPath,
})

function readSettingString(setting: unknown): string {
  if (setting === null || typeof setting !== 'object' || !('value' in setting)) {
    return ''
  }

  const { value } = setting
  if (typeof value === 'string') {
    return value
  }

  return ''
}

function readSettingStringArray(setting: unknown): string[] {
  const raw = readSettingString(setting)
  if (raw.length === 0) return []

  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter(
      (value): value is string =>
        typeof value === 'string' && value.trim().length > 0,
    )
  } catch {
    return []
  }
}

function readReleaseChannel(): 'stable' | 'beta' | 'preview' {
  const value = process.env.BITSENTRY_RELEASE_CHANNEL
  if (value === 'beta' || value === 'preview') {
    return value
  }
  return 'stable'
}

function readPackagedAutoUpdateConfig(): string | null {
  if (!app.isPackaged) return null

  try {
    return readFileSync(path.join(process.resourcesPath, 'app-update.yml'), 'utf8')
  } catch (error) {
    log.warn('[updater] Failed to read packaged app-update.yml:', error)
    return null
  }
}

function flushPendingOAuthCallbacks(): void {
  if (desktopShell.mainWindow === null || desktopShell.mainWindow.isDestroyed() || !rendererReadyForEvents) return

  while (pendingOAuthCallbacks.length > 0) {
    const payload = pendingOAuthCallbacks.shift()
    if (payload === undefined) break
    desktopShell.mainWindow.webContents.send(OAUTH_CALLBACK_CHANNEL, payload)
  }
}

function publishOAuthCallback(payload: OAuthCallbackPayload): void {
  if (desktopShell.mainWindow !== null && !desktopShell.mainWindow.isDestroyed() && rendererReadyForEvents) {
    desktopShell.mainWindow.webContents.send(OAUTH_CALLBACK_CHANNEL, payload)
    return
  }
  pendingOAuthCallbacks.push(payload)
}

function publishRunbooksChanged(): void {
  const window = desktopShell.mainWindow
  if (window === null || window.isDestroyed()) return
  window.webContents.send(RUNBOOKS_CHANGED_EVENT_CHANNEL)
}

function handleDeepLink(rawUrl: string, source: string): void {
  const payload = parseOAuthCallbackUrl(rawUrl)
  log.info("[oauth] Received deep link", {
    source,
    valid: payload.valid,
  })
  if (!payload.valid) {
    log.warn("[oauth] Deep link rejected", { error: payload.error ?? "unknown reason" })
  }

  publishOAuthCallback(payload)
}

function registerDesktopProtocolHandler(): void {
  try {
    if (process.defaultApp && process.argv.length >= 2) {
      const defaultAppEntry = process.argv[1]
      app.setAsDefaultProtocolClient(DESKTOP_PROTOCOL_SCHEME, process.execPath, [
        path.resolve(defaultAppEntry),
      ])
    } else {
      app.setAsDefaultProtocolClient(DESKTOP_PROTOCOL_SCHEME)
    }
  } catch (error) {
    log.warn('[oauth] Failed to register desktop protocol handler:', error)
  }
}

// Single-instance lock
const gotTheLock = app.requestSingleInstanceLock()
if (!gotTheLock) {
  app.quit()
}

app.on('second-instance', (_event, argv) => {
  desktopShell.focusOpenWindow()
  const deepLink = extractDeepLinkFromArgv(argv)
  if (deepLink !== null) {
    handleDeepLink(deepLink, 'second-instance')
  }
})

app.on('open-url', (event, url) => {
  event.preventDefault()
  handleDeepLink(url, 'open-url')
})

// IPC dispatcher
const dispatcher = new DesktopIpcDispatcher({
  logger: log,
  captureException,
  validatePayload: validateIpcPayload,
})

const getAssetPath = desktopShell.getAssetPath
const createSplashWindow = desktopShell.createSplashWindow
const closeSplashWindow = desktopShell.closeSplashWindow
const getBrowserWindow = (): BrowserWindow | null =>
  desktopShell.mainWindow as BrowserWindow | null
const formatStartupError = formatDesktopStartupError
const writeStartupDiagnosticsArtifact = (
  localDispatcher: DesktopIpcDispatcher,
) =>
  writeDesktopStartupDiagnosticsArtifact(app, localDispatcher).catch((error: unknown) => {
    log.warn(String(error))
  })

function waitForRendererReady(): Promise<void> {
  if (rendererReadyForEvents) {
    return Promise.resolve()
  }
  if (rendererReadyPromise === null) {
    rendererReadyPromise = new Promise<void>((resolve) => {
      resolveRendererReady = resolve
    })
  }
  return rendererReadyPromise
}

function writeSmokeMarker(marker: string): void {
  if (smokeMarkerFilePath === undefined || smokeMarkerFilePath.length === 0) return

  try {
    appendFileSync(smokeMarkerFilePath, `${marker}\n`, 'utf8')
  } catch (error) {
    log.error("[smoke] Failed to write marker", { marker }, error)
  }
}

async function destroyAgentRuntime(): Promise<void> {
  await mcpAccess?.stop()
  await agentRuntime?.destroy()
}

async function destroyCodingAgents(): Promise<void> {
  await localAiProvider?.destroy()
  unregisterCodingAgentsHandlers(ipcMain)
  localAiProvider = null
  unregisterAgentUsageHandlers(ipcMain)
  await agentUsage?.destroy()
  agentUsage = null
}

async function destroyRunbookExecution(): Promise<void> {
  await localRunbookExecutionHost?.close()
  localRunbookExecutionHost = null
  await runbookExecutionService?.destroy()
  runbookExecutionService = null
}

async function destroyMcpGateway(): Promise<void> {
  await mcpGateway?.destroy()
  mcpGateway = null
}

const createWindow = async () => {
  await createDesktopMainWindow({
    browserWindow: DesktopBrowserWindow,
    desktopShell,
    isDebug,
    isSmokeTest,
    autoQuitSmokeTest: !isRunbookSmokeScenario,
    smokeTestReadyMarker: SMOKE_TEST_READY_MARKER,
    onSmokeTestReady: () => {
      writeSmokeMarker(SMOKE_TEST_READY_MARKER)
    },
    preloadPath: path.join(__dirname, '../preload/index.js'),
    localRendererPath: path.join(__dirname, '../renderer/index.html'),
    installReactDevTools: async () => {
      const installer = await import('electron-devtools-installer')
      await installer.default(installer.REACT_DEVELOPER_TOOLS)
    },
    setPermissionRequestHandler: (handler) => {
      session.defaultSession.setPermissionRequestHandler(
        handler,
      )
    },
    logger: {
      info: (message) => {
        log.info(message)
      },
      warn: (message) => {
        log.warn(message)
      },
      error: (message) => {
        log.error(message)
      },
    },
    openExternal: (url) => {
      void shell.openExternal(url)
    },
    onRendererReady: () => {
      rendererReadyForEvents = true
      resolveRendererReady?.()
      resolveRendererReady = null
      flushPendingOAuthCallbacks()
    },
    onWindowClosed: () => {
      rendererReadyForEvents = false
      rendererReadyPromise = null
      resolveRendererReady = null
    },
    createMenu: (window) => {
      const menuBuilder = new MenuBuilder(window as BrowserWindow)
      menuBuilder.buildMenu()
    },
    quitApp: () => {
      app.quit()
    },
  })

  const updaterEnablement = getAutoUpdaterEnablement({
    isPackaged: app.isPackaged,
    isSmokeTest,
    currentVersion: app.getVersion(),
    platform: process.platform,
    arch: process.arch,
    releaseChannel: readReleaseChannel(),
    appUpdateConfigContents: readPackagedAutoUpdateConfig(),
    product: 'ce',
  })
  log.transports.file.level = 'info'
  if (updaterController === null) {
    updaterController = startAutoUpdater({
      getWindow: getBrowserWindow,
      shouldEnable: updaterEnablement.enabled,
      disabledReasonCode: updaterEnablement.disabledReasonCode,
      feedUrl: updaterEnablement.feedUrl,
      beforeInstall: async () => {
        log.info('[updater] tearing down runtime before install...')
        try {
          await destroyAgentRuntime()
          await destroyRunbookExecution()
          await destroyMcpGateway()
          await destroyCodingAgents()
          await stopDesktopErrorSourcesSyncScheduler()
        } catch (error) {
          log.error('[updater] teardown error (continuing with install):', error)
        }
      },
    })
  }
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})

const shutdownCoordinator = new DesktopShutdownCoordinator({
  stopUpdater: () => {
    updaterController?.stop()
    updaterController = null
  },
  destroyAgentRuntime,
  destroyCodingAgents,
  closeSentry,
  destroyRunbookExecution,
  destroyMcpGateway,
  stopErrorSourceSync: stopDesktopErrorSourcesSyncScheduler,
  closeDatabase,
  onShutdownError: (step, error) => {
    log.error("[main] Failed to release resource during shutdown", { step }, error)
  },
})

app.on('before-quit', (event) => {
  shutdownCoordinator.handleBeforeQuit(event, () => {
    app.quit()
  })
})

const STARTUP_TASK_TIMEOUT_MS = 10_000

async function runBoundedStartupTask<T>(
  label: string,
  operation: () => Promise<T>,
  timeoutMs = STARTUP_TASK_TIMEOUT_MS,
): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      operation(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`${label} timed out after ${String(timeoutMs)}ms`))
        }, timeoutMs)
      }),
    ])
  } catch (error) {
    log.warn('[main] Bounded startup task failed', { label }, error)
    return undefined
  } finally {
    clearTimeout(timer)
  }
}

app
  .whenReady()
  .then(async () => {
    const startupStartedAt = Date.now()
    log.info(formatDesktopStartupFingerprint(buildGitSha, new Date().toISOString()))

    // Set app name and dock icon (overrides default Electron branding in dev)
    app.setName(APP_DATA_NAME)
    if (process.platform === 'darwin' && app.dock !== undefined) {
      app.dock.setIcon(getAssetPath('icon.png'))
    }

    registerDesktopProtocolHandler()

    const launchDeepLink = extractDeepLinkFromArgv(process.argv)
    if (launchDeepLink !== null) {
      handleDeepLink(launchDeepLink, 'process.argv')
    }

    createSplashWindow()

    try {
      const userDataPath = app.getPath('userData')
      setSshControlBaseDirectory(userDataPath)

      // Initialize database, then run Sentry init and service composition in parallel
      const db = await initializeDatabase()
      const dbReadyMs = Date.now() - startupStartedAt
      const [, composedServices] = await Promise.all([
        runBoundedStartupTask('initSentryIfEnabled', () => initSentryIfEnabled(db)),
        composeServices(db),
      ])
      services = composedServices
      const desktopServices = services
      const servicesReadyMs = Date.now() - startupStartedAt
      const errorSourceCredentialsStore = new ErrorSourceCredentialsStore(getRuntimeUserDataPath(), safeStorage)
      try {
        await migrateLegacySqliteErrorSourceCredentials(db, errorSourceCredentialsStore, {
          onRowError: (error, sourceId) => {
            log.warn('[main] Failed to move error-source tokens into encrypted storage', { sourceId }, error)
          },
        })
      } catch (error) {
        log.warn('[main] Failed to migrate legacy error-source tokens into encrypted storage:', error)
      }
      const connectorCredentialsStore = new LocalConnectorCredentialsStore(userDataPath)
      const mcpCredentialsStore = new LocalMcpCredentialsStore(connectorCredentialsStore)
      const mcpServerRepository = new SqliteMcpServerRepository(db, mcpCredentialsStore)
      mcpGateway = new ExternalMcpGatewayService({
        repository: mcpServerRepository,
        oauthTokenStore: mcpCredentialsStore,
        cacheDir: path.join(userDataPath, 'mcp-cache'),
        openExternalUrl: (url) => shell.openExternal(url),
      })
      const connectorRuntime = createDesktopNodeConnectorRuntimeService(
        [path.join(userDataPath, 'connectors')],
        connectorCredentialsStore,
        createDesktopConnectorStorage(db, connectorCredentialsStore),
      )

      // Register IPC handlers
      dispatcher.registerAll(
        createDesktopErrorSourcesHandlers(db, {
          OauthManagerService,
          connectorRuntime,
          credentialsStore: errorSourceCredentialsStore,
        }),
      )
      dispatcher.registerAll(
        createDesktopConnectorHandlers(connectorRuntime, connectorCredentialsStore),
      )
      dispatcher.registerAll(
        createDesktopMcpHandlers({
          repository: mcpServerRepository,
          gateway: mcpGateway,
        }),
      )
      dispatcher.registerAll(createDesktopSettingsHandlers(desktopServices.settingsUseCases))
      const agentLlmAdapter = createDesktopAgentLlmAdapter(db)
      const globalVariablesService = new DesktopGlobalVariablesService(db)
      const runbookStore = new RunbookStore(
        db,
        globalVariablesService,
        errorSourceCredentialsStore,
      )
      const externalSourceRunbookQueryService = new ExternalSourceRunbookQueryService(
        new SqliteErrorSourcesRepositoryAdapter(db),
        undefined,
        connectorRuntime,
        errorSourceCredentialsStore,
      )
      const runbookResultStore = new SqliteRunbookResultStore(db)
      localAiProvider = new CodingAgentsProviderService(db)
      registerCodingAgentsHandlers(ipcMain, localAiProvider)
      agentUsage = createDesktopAgentUsage({
        db,
        localAiProvider,
        userDataPath,
        openExternal: (url) => shell.openExternal(url),
        getWindow: () => desktopShell.mainWindow,
      })
      registerAgentUsageHandlers(ipcMain, agentUsage)
      agentLlmAdapter.setLocalAiProvider(localAiProvider)

      runbookExecutionService = new RunbookExecutionService(
        runbookStore,
        globalVariablesService,
        agentLlmAdapter,
        externalSourceRunbookQueryService,
        runbookResultStore,
        () => desktopShell.mainWindow,
        undefined,
        localAiProvider,
        connectorRuntime,
        mcpGateway,
      )
      const runbookGateway = createDesktopRunbookGateway({
        store: runbookStore,
        executionService: runbookExecutionService,
      })
      const runbookHandlers = createRunbookHandlers(db, {
        executionService: runbookExecutionService,
        globalVariablesService,
        errorSourceCredentialsStore,
        onRunbooksChanged: publishRunbooksChanged,
      }, { edition: 'ce', runbookGateway })
      dispatcher.registerAll(runbookHandlers)
      localRunbookExecutionHost = new LocalRunbookExecutionHost({
        userDataPath,
        runtime: {
          listRunbooks: () => runbookHandlers['runbooks:list'](),
          deleteRunbook: (runbookId) => runbookHandlers['runbooks:delete']({ id: runbookId }),
          exportRunbooks: (runbookIds, includeGlobals) =>
            runbookHandlers['runbooks:export']({ ids: runbookIds, includeGlobals }),
          exportRunbooksToFile: async (filePath, runbookIds, includeGlobals) => {
            approveRunbookExportPath(filePath)
            return runbookHandlers['runbooks:exportToFile']({
              filePath,
              ids: runbookIds,
              includeGlobals,
            })
          },
          importRunbooksFromFile: async (filePath, options) => {
            approveRunbookImportPaths([filePath])
            return runbookHandlers['runbooks:importFromFile']({ filePath, options })
          },
          executeRunbook: (input) => runbookHandlers['runbooks:execute'](input),
          getExecution: (executionId) => runbookHandlers['runbooks:getExecution']({ executionId }),
          cancelExecution: async (executionId) => {
            await runbookHandlers['runbooks:cancelExecution']({ executionId })
          },
          waitForExecution: async (executionId, options) => {
            await runbookExecutionService?.waitForCompletion(executionId, options)
            return runbookHandlers['runbooks:getExecution']({ executionId })
          },
        },
      })
      dispatcher.registerAll(createDesktopStateHandlers(db))
      dispatcher.registerAll(
        createDesktopDialogHandlers({
          app,
          dialog,
          getWindow: () => desktopShell.mainWindow,
          approveRunbookExportPath,
          approveRunbookImportPaths,
        }),
      )

      // Create agent runtime with LLM adapter
      agentRuntime = createDesktopAgentService(
        {
          llmAdapter: agentLlmAdapter,
          runbookGateway,
          runbookStore,
          onRunbooksChanged: publishRunbooksChanged,
          connectorRuntime,
          authoringProposalStore: new SqliteRunbookAuthoringProposalStore(db),
          loadIncidentMessages: (incidentThreadId) => loadIncidentThreadMessages(db, incidentThreadId),
          saveIncidentMessages: (incidentThreadId, messages, changedIndexes) => saveIncidentThreadMessages(db, incidentThreadId, messages, changedIndexes),
          queueStore: new SqliteAgentQueueStore(db),
          mcpGateway,
          windowGetter: () => desktopShell.mainWindow,
        },
        { AgentRuntimeService },
      )
      dispatcher.registerAll(createAgentHandlers({ agentRuntime, runbookGateway }))
      const activeMcpAccess = createDesktopMcpAccess({
        db,
        agentRuntime,
        llmAdapter: agentLlmAdapter,
        runbookStore,
        connectorRuntime,
        windowGetter: () => desktopShell.mainWindow,
      })
      mcpAccess = activeMcpAccess
      dispatcher.registerAll(activeMcpAccess.handlers)

      // Register direct IPC handlers for preload bridge compatibility.
      // These forward to the dispatcher-registered handlers.
      const directBridgeChannels = [
        'agent:start',
        'agent:send',
        'agent:cancel',
        'agent:updateQueue',
        'agent:restoreQueue',
        'agent:getStatus',
        'agent:getSnapshot',
        'agent:listRunbookAuthoringProposals',
        'agent:approveRunbookAuthoringProposal',
        'agent:rejectRunbookAuthoringProposal',
        'agent:requestRunbookAuthoringRevision',
        'agent:restoreRunbookAuthoringProposal',
        'agent:decideRunbookRun',
        'agent:decideMcpToolCall',
        'runbooks:execute',
        'runbooks:getExecution',
        'runbooks:cancelExecution',
        'incidents:list',
        'incidents:getThreadMessages',
        'incidents:saveThread',
        'incidents:appendThreadMessages',
        'dialog:showSaveDialog',
        'dialog:showOpenDialog',
      ] as const
      for (const channel of directBridgeChannels) {
        ipcMain.handle(channel, async (_event, payload) => dispatcher.dispatch(channel, payload))
      }


      // Sentry telemetry opt-in IPC
      ipcMain.handle('bitsentry:sentry:isEnabled', async () => {
        return isSentryEnabled(db)
      })
      ipcMain.handle('bitsentry:sentry:setEnabled', async (_event, enabled: unknown) => {
        await setSentryEnabled(db, enabled === true)
        return { ok: true }
      })
      ipcMain.handle('bitsentry:telemetry:getStatus', async () => {
        return getTelemetryStatus(db)
      })
      ipcMain.handle('bitsentry:telemetry:setEnabled', async (_event, enabled: unknown) => {
        await setTelemetryEnabled(db, enabled === true)
        return { ok: true }
      })
      // Renderer init gate: only true when both the user has opted in AND the
      // main process actually has a DSN configured. Without a DSN, main never
      // initializes the Sentry main client, so the renderer SDK can't reach it
      // (appears as "sentry-ipc://" CSP errors or "scheme not supported").
      ipcMain.handle('bitsentry:sentry:rendererShouldInit', async () => {
        if (!hasSentryDsn()) return false
        return isSentryEnabled(db)
      })
      ipcMain.handle('bitsentry:analytics:getContext', async () => {
        return getDesktopAnalyticsContext(db)
      })
      ipcMain.handle('bitsentry:analytics:markFirstRunCaptured', async () => {
        await markDesktopFirstRunCaptured(db)
        return { ok: true }
      })

      const upsertSetting = async (
        key: string,
        value: string,
        type = 'string',
        description?: string,
      ): Promise<void> => {
        const now = new Date().toISOString()
        await db.setting.upsert({
          where: { key },
          update: { value, type, description, updatedAt: now },
          create: { key, value, type, description, createdAt: now, updatedAt: now },
        })
      }

      ipcMain.handle('bitsentry:llm:getProviders', async () => {
        const providerKeys: readonly LocalAiProviderKey[] = [
          'claude_code',
          'codex',
          'opencode',
          'antigravity',
        ]
        const settingKeys = [
          'llm.provider',
          ...providerKeys.flatMap((providerKey) => [
            `llm.${providerKey}.model`,
            `llm.${providerKey}.availableModels`,
          ]),
        ]
        const settingRows = await db.setting.findMany({
          where: { key: { in: settingKeys } },
        })
        const settingsByKey = new Map(
          settingRows
            .filter((row): row is typeof row & { key: string } => typeof row.key === 'string')
            .map((row) => [row.key, row] as const),
        )
        const primaryKey = getDesktopLocalPrimaryProviderKey(
          readSettingString(settingsByKey.get('llm.provider')),
        )

        const listReadyModels = async (
          provider: LocalAiProviderService,
          providerKey: LocalAiProviderKey,
          isReady: boolean,
        ): Promise<string[]> => {
          if (!isReady) return []
          return provider.listModels(providerKey)
        }

        return buildDesktopLocalProviderRecords({
          localAiProvider,
          primaryProviderKey: primaryKey,
          normalizeModel: (providerKey, rawModel) =>
            getCatalogModel(providerKey, rawModel)?.id ?? rawModel,
          readModelSetting: (providerKey) =>
            Promise.resolve(readSettingString(settingsByKey.get(`llm.${providerKey}.model`))),
          readAvailableModels: (providerKey) =>
            Promise.resolve(readSettingStringArray(settingsByKey.get(`llm.${providerKey}.availableModels`))),
          resolveAvailableModels: (providerKey, isReady, provider) =>
            listReadyModels(
              provider as LocalAiProviderService,
              providerKey,
              isReady,
            ),
        })
      })

      ipcMain.handle(
        'bitsentry:llm:saveProvider',
        async (
          _event,
          providerKey: string,
          config: { model?: string; availableModels?: string[]; isSelectable?: boolean; isPrimary?: boolean },
        ) => {
          if (!isDesktopLocalAiProviderKey(providerKey)) {
            throw new Error(`Unsupported provider key: ${providerKey}`)
          }
          await saveDesktopProviderSettings({
            providerKey,
            config,
            upsertSetting,
          })

          return { ok: true }
        },
      )

      ipcMain.handle('bitsentry:database:reset', async () => {
        await activeMcpAccess.stop()
        await mcpGateway?.reset()
        await mcpCredentialsStore.clearAll()
        await resetDatabase()
        await activeMcpAccess.sync()
        return { ok: true }
      })

      // Register the tRPC IPC handler BEFORE creating the window so early renderer RPCs never race startup.
      const trpcIpcHandler = createIPCHandler({
        router: createDesktopTrpcRouter(dispatcher),
        windows: [],
      })

      const activeLocalAiProvider = localAiProvider
      const activeLocalRunbookExecutionHost = localRunbookExecutionHost
      // Run SQLite startup recovery and defaults sequentially so DbClient.$transaction
      // calls never interleave on the shared better-sqlite3 connection.
      await runBoundedStartupTask('markStaleRunningSessionsFailed', () =>
        runbookResultStore.markStaleRunningSessionsFailed({
          onRowError: (error, context) => {
            log.error(
              "[runbooks] Stale-session recovery skipped result",
              { resultId: context.resultId, executionId: context.executionId },
              error,
            )
          },
        }),
      )
      await runBoundedStartupTask('localAiProvider.loadSettings', () => activeLocalAiProvider.loadSettings())
      await runBoundedStartupTask('localRunbookExecutionHost.start', () => activeLocalRunbookExecutionHost.start())
      await runBoundedStartupTask('mcpAccess.sync', () => activeMcpAccess.sync())


      log.debug("[main] Registered IPC channels", {
        count: dispatcher.getRegisteredChannels().length,
      })
      void writeStartupDiagnosticsArtifact(dispatcher)

      const ipcReadyMs = Date.now() - startupStartedAt
      await createWindow()
      const mainWindow = getBrowserWindow()
      if (mainWindow !== null) {
        trpcIpcHandler.attachWindow(mainWindow)
      }
      log.info('[main] Startup timing', {
        dbReadyMs,
        servicesReadyMs,
        ipcReadyMs,
        windowReadyMs: Date.now() - startupStartedAt,
      })

      if (isSmokeTest && isRunbookSmokeScenario) {
        await waitForRendererReady()
        const runbookId = randomUUID()
        await dispatcher.dispatch('runbooks:create', {
          id: runbookId,
          title: 'Smoke: executable local runbook',
          description: 'Packaged smoke fixture with one portable shell action.',
        })
        await dispatcher.dispatch('runbooks:saveAction', {
          runbookId,
          action: {
            id: randomUUID(),
            type: 'shell',
            title: 'Complete smoke runbook',
            command: 'node -e "process.exit(0)"',
            sortOrder: 0,
          },
        })
        const started = await dispatcher.dispatch('runbooks:execute', { runbookId })
        if (
          started === null ||
          typeof started !== 'object' ||
          typeof (started as { executionId?: unknown }).executionId !== 'string'
        ) {
          throw new Error('Runbook smoke scenario did not return an execution id')
        }
        const executionId = (started as { executionId: string }).executionId
        const execution = await runbookExecutionService.waitForCompletion(executionId, {
          timeoutMs: 10_000,
        })
        if (execution?.status !== 'completed') {
          throw new Error(`Runbook smoke scenario did not complete: ${execution?.status ?? 'missing'}`)
        }
        log.warn(SMOKE_RUNBOOK_COMPLETE_MARKER)
        writeSmokeMarker(SMOKE_RUNBOOK_COMPLETE_MARKER)
        app.quit()
      }

      app.on('activate', () => {
        if (desktopShell.mainWindow === null) {
          void createWindow()
            .then(() => {
              const reopened = getBrowserWindow()
              if (reopened !== null) {
                trpcIpcHandler.attachWindow(reopened)
              }
            })
            .catch((error: unknown) => {
              log.error('[main] Failed to recreate window on activate', error)
            })
        }
      })
    } catch (error) {
      closeSplashWindow()
      log.error('[main] Startup failed:', error)
      dialog.showErrorBox(
        `${APP_NAME} failed to start`,
        `${formatStartupError(error)}\n\nSee the log file at:\n${path.join(
          app.getPath('logs'),
          'main.log',
        )}`,
      )
      app.quit()
    }
  })
  .catch((error: unknown) => {
    closeSplashWindow()
    log.error('[main] Fatal bootstrap error:', error)
    app.quit()
  })
