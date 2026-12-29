import { collectRunbookGlobalReferences } from "./import-export";
import type {
  RunbookActionRecord,
  RunbookActionType,
  RunbookContextV1,
  RunbookRecord,
} from "./desktop-runbook.types";

const filled = (value: string | undefined) => value === "" ? undefined : value;

/** What a run's history, an export and the AI see of a step. A step login never goes in here. */
function actionPayload<T>(action: RunbookActionRecord<T>): RunbookContextV1<T>["actions"][number]["payload"] {
  const shared = { parameters: action.parameters?.length === 0 ? undefined : action.parameters, logFilter: action.logFilter };
  switch (action.type) {
    case "shell":
      return { ...shared, command: filled(action.command) };
    case "llm":
      return { ...shared, prompt: filled(action.prompt), llmModel: filled(action.llmModel), llmProviderKey: action.llmProviderKey };
    case "http":
      return {
        ...shared,
        url: filled(action.url),
        method: action.method,
        headers: action.headers?.length === 0 ? undefined : action.headers,
        body: action.body,
      };
    case "connector":
      return { ...shared, connectorId: filled(action.connectorId), connectorActionId: filled(action.connectorActionId), connectorInput: action.connectorInput };
    case "external_source":
      return { ...shared, query: filled(action.query), sourceId: filled(action.sourceId) };
    default:
      return { ...shared, telemetryConfig: action.telemetryConfig };
  }
}

export function buildRunbookContext<T>(
  runbook: RunbookRecord<T>,
  globals: ReadonlyArray<{ key: string; secure?: boolean; description?: string }>,
  purposeText: string,
): RunbookContextV1<T> {
  const actionTypeCounts: Record<RunbookActionType, number> = {
    shell: 0,
    llm: 0,
    http: 0,
    connector: 0,
    external_source: 0,
    telemetry_existing_entry: 0,
    data_source_query: 0,
    telemetry_ingest: 0,
    diagnosis: 0,
  };
  for (const action of runbook.actions) actionTypeCounts[action.type] += 1;

  const context: RunbookContextV1<T> = {
    format: "bitsentry.runbook.context",
    version: 1,
    runbook: {
      id: runbook.id,
      title: runbook.title,
      description: runbook.description,
      revisionNumber: runbook.revisionNumber,
      updatedAt: runbook.updatedAt,
      actionCount: runbook.actions.length,
    },
    summary: {
      purposeText,
      actionTypeCounts,
      orderedActionTitles: runbook.actions.map((action) => action.title),
    },
    actions: runbook.actions.map((action, index) => ({
      id: action.id,
      order: index + 1,
      type: action.type,
      title: action.title,
      payload: actionPayload(action),
    })),
  };

  const globalReferences = collectRunbookGlobalReferences(runbook).map((key) => {
    const definition = globals.find((candidate) => candidate.key === key);
    return { key, secure: definition?.secure === true ? true : undefined, description: filled(definition?.description) };
  });
  if (globalReferences.length > 0) context.globalReferences = globalReferences;
  return context;
}
