import { createDesktopConnectorStorage } from './sqlite-connector-storage.js'
import {
  createDesktopEditionRunbookRuntimeBindings,
  createDesktopEditionRunbookRuntimeFactory,
  type DesktopRunbookRuntimeExecutionService,
  type DesktopRunbookRuntimeDatabase,
  type DesktopRunbookRuntimeHandlers,
  type DesktopRunbookRuntimeOptions,
} from '@bitsentry-ce/core/features/runbooks/desktop-runbook-runtime'
import { DesktopGlobalVariablesService } from '@bitsentry-ce/core/features/runbooks'
import { closeDatabase, initializeDatabase } from './database-index.js'
import { createDesktopYamlRunbookHandlers as createRunbookHandlers } from '@bitsentry-ce/core/features/runbooks/create-desktop-yaml-runbook-handlers'
import { ExternalSourceRunbookQueryService } from '@bitsentry-ce/core/features/error-sources'
import {
  SqliteRunbookResultStore,
  DEFAULT_RUNBOOK_EXECUTION_HEARTBEAT_GRACE_MS,
} from "@bitsentry-ce/core/features/runbooks/desktop-runbook-result.store";
import {
  createDesktopAgentLlmAdapter,
  type AgentLlmCredentialsStore,
} from '@bitsentry-ce/coding-agents'
import path from "path";
import { DesktopRunbookStore as RunbookStore } from '@bitsentry-ce/core/features/runbooks/desktop-runbook.store'
import { CodingAgentsProviderService } from './desktop-coding-agents.js'
import { SqliteErrorSourcesRepositoryAdapter } from '@bitsentry-ce/core/features/error-sources/desktop-sqlite-error-sources.adapter'
import {
  approveRunbookExportPath,
  approveRunbookImportPaths,
} from "@bitsentry-ce/core/features/runbooks/desktop-trusted-runbook-paths";
import {
  createDesktopNodeConnectorRuntimeService,
  resolveDesktopConnectorDirectories,
} from "@bitsentry-ce/core/features/connectors/node";
import type { DesktopConnectorRuntimeService } from "@bitsentry-ce/core/features/connectors";
import type { ExternalMcpGatewayPort } from "@bitsentry-ce/core/features/mcp";
import {
  getRuntimeUserDataPath,
  setRuntimeDefaultAppDataName,
} from './runtime-paths.js'
import { LocalConnectorCredentialsStore } from "./connector-credentials-store.js";

type DesktopRunbookDatabase = Awaited<ReturnType<typeof initializeDatabase>> &
  DesktopRunbookRuntimeDatabase;

async function initializeRunbookDatabase(): Promise<DesktopRunbookDatabase> {
  return (await initializeDatabase()) as DesktopRunbookDatabase;
}

const createRuntimeRunbookHandlers = (
  db: DesktopRunbookDatabase,
  args: Parameters<typeof createRunbookHandlers>[1],
): DesktopRunbookRuntimeHandlers => createRunbookHandlers(db, args);

type DesktopRunbookExecutionServiceClass = new (
  runbookStore: InstanceType<typeof RunbookStore>,
  globalVariablesService: DesktopGlobalVariablesService,
  agentLlmAdapter: ReturnType<typeof createDesktopAgentLlmAdapter>,
  externalSourceRunbookQueryService: InstanceType<
    typeof ExternalSourceRunbookQueryService
  >,
  runbookResultStore: InstanceType<typeof SqliteRunbookResultStore>,
  windowGetter: () => null,
  executionOptions: undefined,
  localAiProvider: InstanceType<typeof CodingAgentsProviderService>,
  connectorRuntime?: DesktopConnectorRuntimeService,
  mcpGateway?: ExternalMcpGatewayPort,
) => DesktopRunbookRuntimeExecutionService;

type CreateDesktopEditionRunbookRuntimeFactoryOptions = {
  RunbookExecutionService: DesktopRunbookExecutionServiceClass;
  setRuntimeUserDataPath(userDataPath: string): void;
  defaultAppDataName?: string;
  createLlmProviderCredentialsStore?: () => AgentLlmCredentialsStore;
};

export { type DesktopRunbookRuntimeOptions };

export function createDesktopEditionRunbookRuntime(
  options: CreateDesktopEditionRunbookRuntimeFactoryOptions,
): ReturnType<typeof createDesktopEditionRunbookRuntimeFactory> {
  if (options.defaultAppDataName !== undefined) {
    setRuntimeDefaultAppDataName(options.defaultAppDataName);
  }

  let connectorDb: DesktopRunbookDatabase | undefined
  const bindings = createDesktopEditionRunbookRuntimeBindings({
    defaultStaleHeartbeatGraceMs: DEFAULT_RUNBOOK_EXECUTION_HEARTBEAT_GRACE_MS,
    async initializeDatabase() { connectorDb = await initializeRunbookDatabase(); return connectorDb },
    closeDatabase,
    setRuntimeUserDataPath(userDataPath: string) {
      options.setRuntimeUserDataPath(userDataPath);
    },
    createAgentLlmAdapter(db: DesktopRunbookDatabase) {
      return createDesktopAgentLlmAdapter(
        db,
        options.createLlmProviderCredentialsStore?.(),
      );
    },
    GlobalVariablesService: DesktopGlobalVariablesService,
    RunbookStore,
    ErrorSourcesRepositoryAdapter: SqliteErrorSourcesRepositoryAdapter,
    ExternalSourceRunbookQueryService,
    RunbookResultStore: SqliteRunbookResultStore,
    LocalAiProvider: CodingAgentsProviderService,
    RunbookExecutionService: options.RunbookExecutionService,
    createConnectorRuntime() {
      const userDataPath = getRuntimeUserDataPath();
      const credentials = new LocalConnectorCredentialsStore(userDataPath);
      if (!connectorDb) throw new Error("Initialize the database before connector runtime creation.");
      return createDesktopNodeConnectorRuntimeService(
        resolveDesktopConnectorDirectories([path.join(userDataPath, "connectors")]),
        credentials,
        createDesktopConnectorStorage(connectorDb, credentials),
      );
    },
    createRunbookHandlers: createRuntimeRunbookHandlers,
    approveRunbookExportPath,
    approveRunbookImportPaths,
  });

  return createDesktopEditionRunbookRuntimeFactory(bindings);
}
