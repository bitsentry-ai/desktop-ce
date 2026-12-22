import { collectRunbookGlobalReferences } from "./import-export";
import type {
  RunbookActionRecord,
  RunbookActionType,
  RunbookContextV1,
  RunbookRecord,
} from "./desktop-runbook.types";

type ActionPayload<T> = RunbookContextV1<T>["actions"][number]["payload"];

/** What a run's history, an export and the AI see of a step. A step login never goes in here. */
function actionPayload<T>(action: RunbookActionRecord<T>): ActionPayload<T> {
  const payload: ActionPayload<T> = {};
  const copyFilled = (...keys: Array<"command" | "prompt" | "llmModel" | "url" | "query" | "sourceId" | "pluginId" | "pluginActionId">) => {
    for (const key of keys) {
      const value = action[key];
      if (value !== undefined && value.length > 0) payload[key] = value;
    }
  };
  if (action.parameters !== undefined && action.parameters.length > 0) payload.parameters = action.parameters;
  payload.logFilter = action.logFilter;
  switch (action.type) {
    case "shell":
      copyFilled("command");
      break;
    case "llm":
      copyFilled("prompt", "llmModel");
      payload.llmProviderKey = action.llmProviderKey;
      break;
    case "http":
      copyFilled("url");
      payload.method = action.method;
      if (action.headers !== undefined && action.headers.length > 0) payload.headers = action.headers;
      payload.body = action.body;
      break;
    case "plugin":
      copyFilled("pluginId", "pluginActionId");
      payload.pluginInput = action.pluginInput;
      break;
    case "external_source":
      copyFilled("query", "sourceId");
      break;
    default:
      payload.telemetryConfig = action.telemetryConfig;
  }
  return payload;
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
    plugin: 0,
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
    const reference: NonNullable<RunbookContextV1["globalReferences"]>[number] = { key };
    if (definition?.secure === true) reference.secure = true;
    if (definition?.description !== undefined && definition.description.length > 0) {
      reference.description = definition.description;
    }
    return reference;
  });
  if (globalReferences.length > 0) context.globalReferences = globalReferences;
  return context;
}
