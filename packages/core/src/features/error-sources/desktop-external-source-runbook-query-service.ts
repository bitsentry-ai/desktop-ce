import type { JsonObject } from "../../shared/json";
import {
  DEFAULT_EXTERNAL_SOURCE_QUERY_LIMIT,
} from "./external-source-query.schemas";
import type {
  ErrorSource,
  ErrorSourceConfiguration,
} from "./desktop-error-sources.types";
import {
  createDesktopNodeConnectorRuntimeService,
} from "../connectors/desktop-connector-runtime.node";
import type {
  DesktopConnectorRuntimeService,
} from "../connectors/desktop-connector-registry";
import {
  errorSourceProviderActionKeySchema,
  hasErrorSourceProviderAction,
  resolveErrorSourceProviderActionId,
} from "./desktop-connector-error-source-actions";
import { refreshSourceAccessToken } from "./refresh-source-access-token";
import {
  resolveErrorSourceCredentials,
  type ErrorSourceCredentialsStore,
} from "./resolve-error-source-credentials";
import {
  buildGenericConnectorQueryInput,
  buildConnectorAuthFromSource,
  readConnectorIssueBatch,
  readSourceConnectorId,
} from "./desktop-error-source-connector-helpers";

export interface ExternalSourceRunbookQueryInput {
  sourceId: string;
  query: string;
  signal?: AbortSignal;
}

export interface ExternalSourceRunbookQueryExecutor {
  execute(input: ExternalSourceRunbookQueryInput): Promise<string>;
}

type DesktopExternalSourceSourcesRepository = {
  findById(id: string): Promise<ErrorSource | null>;
  update(input: {
    id: string;
    accessTokenRef?: string | null;
    refreshTokenRef?: string | null;
    expiresAt?: string | null;
    grantedScopes?: string[];
    configuration?: ErrorSourceConfiguration;
  }): Promise<ErrorSource | null>;
};

function readQueryInput(input: ExternalSourceRunbookQueryInput) {
  const sourceId = input.sourceId.trim();
  const query = input.query.trim();

  if (sourceId.length === 0) {
    throw new Error("External Source action is missing a selected source");
  }
  if (query.length === 0) {
    throw new Error("External Source action is missing a query");
  }

  return { sourceId, query };
}

function readConnectorOutput(data: unknown): string {
  if (
    data !== null &&
    typeof data === "object" &&
    !Array.isArray(data) &&
    typeof (data as { output?: unknown }).output === "string"
  ) {
    return ((data as { output: string }).output).trim();
  }

  throw new Error("External Source connector returned no output");
}

function readTrimmedRecordString(
  record: JsonObject,
  key: string,
): string | null {
  const value = record[key];
  if (typeof value !== "string") {
    return null;
  }

  const normalized = value.trim();
  if (normalized.length === 0) {
    return null;
  }

  return normalized;
}

function readFirstTrimmedRecordString(
  record: JsonObject,
  keys: string[],
): string | null {
  for (const key of keys) {
    const value = readTrimmedRecordString(record, key);
    if (value !== null) {
      return value;
    }
  }

  return null;
}

function readGenericConnectorIssueTitle(
  record: JsonObject,
  index: number,
): string {
  const title = readFirstTrimmedRecordString(record, [
    "title",
    "message",
    "name",
  ]);
  if (title !== null) {
    return title;
  }

  return `Item ${String(index + 1)}`;
}

function formatGenericConnectorIssueLine(issue: unknown, index: number): string {
  if (issue === null || typeof issue !== "object" || Array.isArray(issue)) {
    return `${String(index + 1)}. ${JSON.stringify(issue)}`;
  }

  const record = issue as JsonObject;
  const fragments = [readGenericConnectorIssueTitle(record, index)];
  const identifier = readFirstTrimmedRecordString(record, ["id", "issueId"]);
  if (identifier !== null) {
    fragments.push(`#${identifier}`);
  }

  const project = readFirstTrimmedRecordString(record, [
    "projectIdentifier",
    "projectId",
  ]);
  if (project !== null) {
    fragments.push(`project=${project}`);
  }

  return `${String(index + 1)}. ${fragments.join(" - ")}`;
}

function readOptionalConnectorOutput(data: unknown): string | undefined {
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    return undefined;
  }

  const output = (data as { output?: unknown }).output;
  if (typeof output !== "string") {
    return undefined;
  }

  const normalized = output.trim();
  if (normalized.length === 0) {
    return undefined;
  }

  return normalized;
}

function formatGenericConnectorQueryResults(input: {
  source: ErrorSource;
  query: string;
  issues: unknown[];
  hasMore: boolean;
  limit: number;
}): string {
  let resultCount = String(input.issues.length);
  if (input.hasMore) {
    resultCount = `${resultCount}+`;
  }

  const lines = [
    `Source: ${input.source.name} (${input.source.sourceType})`,
    `Query: ${input.query}`,
    `Results: ${resultCount}`,
  ];

  for (const [index, issue] of input.issues.slice(0, input.limit).entries()) {
    lines.push(formatGenericConnectorIssueLine(issue, index));
  }

  return lines.join("\n");
}

async function executeCustomConnectorQuery(args: {
  source: ErrorSource;
  query: string;
  limit: number;
  sourcesRepository: DesktopExternalSourceSourcesRepository;
  connectorRuntime: DesktopConnectorRuntimeService;
  credentialsStore?: ErrorSourceCredentialsStore;
  signal?: AbortSignal;
}): Promise<{
      output?: string;
      issues?: unknown[];
      hasMore?: boolean;
    }> {
  const { source, query, limit, sourcesRepository, connectorRuntime, credentialsStore, signal } =
    args;
  const connectorId = readSourceConnectorId(source);
  const connector = connectorRuntime.getConnector(connectorId);
  const metadata = connector?.metadata?.dataSource;
  if (connector === null || metadata?.sourceType !== source.sourceType) {
    throw new Error(
      `External Source connector "${connectorId}" does not match source type ${source.sourceType}`,
    );
  }

  const accessTokenRef = await refreshSourceAccessToken({
    source,
    sourcesRepository,
    connectorRuntime,
    credentialsStore,
    signal,
  });
  const refreshedSource = { ...source, accessTokenRef };
  const auth = await buildConnectorAuthFromSource(refreshedSource, connectorRuntime);
  const input = buildGenericConnectorQueryInput({
    source: refreshedSource,
    query,
    limit,
  });

  const runAction = async (
    action: "queryIssues" | "searchAlerts",
    label: string,
  ) => {
    const result = await connectorRuntime.executeAction(
      {
        connectorId,
        actionId: resolveErrorSourceProviderActionId({
          runtime: connectorRuntime,
          connectorId,
          sourceType: source.sourceType,
          action,
        }),
        auth,
        input,
      },
      signal === undefined ? undefined : { signal },
    );
    if (!result.ok) {
      throw new Error(
        `Connector "${connectorId}" failed to ${label} for external source "${source.name}": ${result.summary}`,
      );
    }
    return result.data;
  };

  if (hasErrorSourceProviderAction(connector, errorSourceProviderActionKeySchema.enum.queryIssues)) {
    const data = await runAction("queryIssues", "query issues");
    const page = readConnectorIssueBatch(data);
    return {
      output: readOptionalConnectorOutput(data),
      issues: page?.issues,
      hasMore: page?.hasMore,
    };
  }

  if (hasErrorSourceProviderAction(connector, errorSourceProviderActionKeySchema.enum.searchAlerts)) {
    return { output: readConnectorOutput(await runAction("searchAlerts", "search alerts")) };
  }

  throw new Error(
    `External Source provider ${source.sourceType} does not declare a query action yet`,
  );
}

export class ExternalSourceRunbookQueryService
  implements ExternalSourceRunbookQueryExecutor
{
  constructor(
    private readonly sourcesRepository: DesktopExternalSourceSourcesRepository,
    private readonly options?: { defaultLimit?: number },
    private readonly connectorRuntime: DesktopConnectorRuntimeService = createDesktopNodeConnectorRuntimeService(),
    private readonly credentialsStore?: ErrorSourceCredentialsStore,
  ) {}

  async execute(input: ExternalSourceRunbookQueryInput): Promise<string> {
    const { sourceId, query } = readQueryInput(input);

    const storedSource = await this.sourcesRepository.findById(sourceId);
    let source: ErrorSource | null = null;
    if (storedSource !== null) {
      source = await resolveErrorSourceCredentials(storedSource, this.credentialsStore);
    }
    if (source === null) {
      throw new Error(`Selected external source ${sourceId} was not found`);
    }

    const limit =
      this.options?.defaultLimit ?? DEFAULT_EXTERNAL_SOURCE_QUERY_LIMIT;
    const customQuery = await executeCustomConnectorQuery({
      source,
      query,
      limit,
      sourcesRepository: this.sourcesRepository,
      connectorRuntime: this.connectorRuntime,
      credentialsStore: this.credentialsStore,
      signal: input.signal,
    });
    if (typeof customQuery.output === "string" && customQuery.output.length > 0) {
      return customQuery.output;
    }

    return formatGenericConnectorQueryResults({
      source,
      query,
      issues: customQuery.issues ?? [],
      hasMore: customQuery.hasMore === true,
      limit,
    });
  }
}
