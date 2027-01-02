import type { JsonObject } from '../../json.types'
import type { ReactNode } from "react";
import { AlertCircle, Bot, Globe, Puzzle, Terminal, type LucideIcon } from "../../icons";
import { getSharedI18nInstance, useTranslation } from "@bitsentry-ce/i18n";
import { previewRunbookLogFilter, resolveCatalogModel, resolveCatalogModelForProvider, validateRunbookLogFilterConfig } from "@bitsentry-ce/core";
import { cn } from "../../lib/utils";
import type {
  ConnectorDescriptor,
  RunbookActionParameter,
  RunbookActionRecord,
  RunbookActionType,
  RunbookHttpHeader,
  RunbookLlmProviderKey,
} from "../../services";
import { MISSING_SOURCE_SELECT_VALUE } from "./RunbookActionFieldShared";
import type { TranslationFn } from "./types";

const MUTED_BADGE_CLASS = "border-border bg-muted/60 text-muted-foreground [&>svg]:text-muted-foreground";

export type ActionMeta = {
  labelKey: string;
  icon: LucideIcon;
  badgeCls: string;
  placeholderKey: string;
  fieldLabelKey: string;
  fieldPlaceholderKey: string;
};

export const ACTION_TYPES = [
  "shell",
  "llm",
  "http",
  "connector",
  "external_source",
] as const satisfies readonly RunbookActionType[];

export type SupportedActionType = (typeof ACTION_TYPES)[number];

export const ACTION_META: Record<SupportedActionType, ActionMeta> = {
  shell: {
    labelKey: "runbooks.runbook.actionTypeShell",
    icon: Terminal,
    badgeCls: MUTED_BADGE_CLASS,
    placeholderKey: "runbooks.runbook.exampleRunBackupScript",
    fieldLabelKey: "runbooks.runbook.command",
    fieldPlaceholderKey: "runbooks.runbook.fetchLogsPlaceholder",
  },
  llm: {
    labelKey: "runbooks.runbook.actionTypeAi",
    icon: Bot,
    badgeCls: MUTED_BADGE_CLASS,
    placeholderKey: "runbooks.runbook.exampleAnalyzeTheOutput",
    fieldLabelKey: "runbooks.runbook.prompt",
    fieldPlaceholderKey: "runbooks.runbook.analyzeErrorsPlaceholder",
  },
  http: {
    labelKey: "runbooks.runbook.actionTypeHttp",
    icon: Globe,
    badgeCls: MUTED_BADGE_CLASS,
    placeholderKey: "runbooks.runbook.exampleFetchApiData",
    fieldLabelKey: "runbooks.runbook.url",
    fieldPlaceholderKey: "runbooks.runbook.apiEndpointPlaceholder",
  },
  connector: {
    labelKey: "runbooks.runbook.actionTypeConnector",
    icon: Puzzle,
    badgeCls: MUTED_BADGE_CLASS,
    placeholderKey: "runbooks.runbook.exampleQueryGitHubIssues",
    fieldLabelKey: "runbooks.runbook.connectorAction",
    fieldPlaceholderKey: "runbooks.runbook.selectAConnectorAction",
  },
  external_source: {
    labelKey: "runbooks.runbook.actionTypeExternalSource",
    icon: AlertCircle,
    badgeCls: MUTED_BADGE_CLASS,
    placeholderKey: "runbooks.runbook.exampleSearchRecentErrors",
    fieldLabelKey: "runbooks.runbook.query",
    fieldPlaceholderKey: "runbooks.runbooks.isUnresolvedLevelError",
  },
};

const ACTION_TYPE_SET = new Set<SupportedActionType>(ACTION_TYPES);
const UNSUPPORTED_ACTION_META: ActionMeta = {
  labelKey: "runbooks.runbook.actionTypeUnsupported",
  icon: AlertCircle,
  badgeCls: "text-muted-foreground bg-muted border-border",
  placeholderKey: "runbooks.runbook.unsupportedActionType",
  fieldLabelKey: "runbooks.runbook.input",
  fieldPlaceholderKey: "runbooks.runbook.emptyPlaceholder",
};

type LlmModelOption = { providerKey: RunbookLlmProviderKey; modelId: string };

export type RunbookActionRenderState = {
  modelBorderClass: string;
  isMissingErrorSource: boolean;
  parameterErrors: string[];
  logFilterErrors: string[];
  logFilterPreview: ReturnType<typeof previewRunbookLogFilter>;
  logFilterSample: string;
  canSaveAction: boolean;
  llmProviderHint: string;
  headers: RunbookHttpHeader[];
  isGetHttpMethod: boolean;
  httpBodyValue: string;
  httpBodyPlaceholder: string;
  sourceSelectValue: string;
  sourceSelectClass: string;
  sourceHelpClass: string;
  sourceHelpText: string;
  sourcePlaceholderText: string;
  parameters: RunbookActionParameter[];
  logFilterToggleText: string;
};

export function getActionMeta(type: RunbookActionType): ActionMeta {
  return ACTION_TYPE_SET.has(type as SupportedActionType) ? ACTION_META[type as SupportedActionType] : UNSUPPORTED_ACTION_META;
}

export function validateActionParameters(
  parameters: RunbookActionParameter[] | undefined,
  t: TranslationFn = getSharedI18nInstance().t,
): string[] {
  if (parameters === undefined || parameters.length === 0) return [];
  const seenKeys = new Set<string>();
  const errors: string[] = [];
  parameters.forEach((parameter, index) => {
    const key = parameter.key.trim();
    if (key.length === 0) {
      errors.push(t("runbooks.runbook.parameterMissingKey", { number: index + 1 }));
      return;
    }
    if (!/^[a-zA-Z0-9_.-]+$/.test(key)) {
      errors.push(t("runbooks.runbook.parameterKeyFormat", { key }));
    }
    if (seenKeys.has(key)) errors.push(t("runbooks.runbook.parameterKeyDuplicated", { key }));
    else seenKeys.add(key);
    if (parameter.secure === true && parameter.defaultValue !== undefined && parameter.defaultValue.trim().length > 0) {
      errors.push(t("runbooks.runbook.secureParameterNoDefault", { key }));
    }
  });
  return errors;
}

function summarizeConnectorAction(
  action: RunbookActionRecord,
  connectorDescriptors: ConnectorDescriptor[],
  suffix: string,
  t: (key: string) => string,
): string {
  const hasConnector = action.connectorId !== undefined && action.connectorId.length > 0;
  const selectedConnector = hasConnector ? connectorDescriptors.find((connector) => connector.id === action.connectorId) : undefined;
  const connectorLabel =
    hasConnector ? (selectedConnector?.name ?? action.connectorId ?? "") : t("runbooks.runbook.noConnectorSelected");
  const selectedAction = selectedConnector?.actions.find((item) => item.id === action.connectorActionId);
  let actionLabel = t("runbooks.runbook.noConnectorActionSelected");
  if (selectedAction !== undefined) actionLabel = selectedAction.title;
  else if (action.connectorActionId?.trim().length) actionLabel = action.connectorActionId;
  return `${connectorLabel} · ${actionLabel}${suffix}`;
}

function summarizeLlmAction(
  action: RunbookActionRecord,
  providerLabelsByKey: Partial<Record<RunbookLlmProviderKey, string>>,
  suffix: string,
  t: (key: string, options?: JsonObject) => string,
): string {
  const modelLabel = action.llmModel?.trim() || t("runbooks.runbook.primaryProviderDefaultModel");
  if (action.llmProviderKey === undefined) return `${modelLabel}${suffix}`;
  return `${modelLabel} · ${providerLabelsByKey[action.llmProviderKey] ?? action.llmProviderKey}${suffix}`;
}

function summarizeExternalSourceAction(
  action: RunbookActionRecord,
  errorSourceLabelsById: Record<string, string>,
  suffix: string,
  t: (key: string, options?: JsonObject) => string,
): string {
  let sourceLabel = t("runbooks.runbook.noSourceSelected");
  if (action.sourceId !== undefined && action.sourceId.length > 0) {
    sourceLabel = errorSourceLabelsById[action.sourceId] ?? t("runbooks.runbook.missingSource", { id: action.sourceId.slice(0, 8) });
  }
  const hasQuery = action.query !== undefined && action.query.length > 0;
  return hasQuery ? `${sourceLabel} - ${action.query}${suffix}` : `${sourceLabel}${suffix}`;
}

export function actionSummary(
  action: RunbookActionRecord,
  errorSourceLabelsById: Record<string, string>,
  providerLabelsByKey: Partial<Record<RunbookLlmProviderKey, string>>,
  connectorDescriptors: ConnectorDescriptor[],
  t: (key: string, options?: JsonObject) => string,
): string {
  const parts: string[] = [];
  if (action.parameters !== undefined && action.parameters.length > 0) {
    parts.push(t("runbooks.runbook.parameterCount", { count: action.parameters.length }));
  }
  if (action.logFilter !== undefined) parts.push(t("runbooks.runbook.logFilter"));
  const suffix = parts.length === 0 ? "" : ` · ${parts.join(" · ")}`;

  if (action.type === "shell") return `${action.command || t("runbooks.runbook.noCommandSet")}${suffix}`;
  if (action.type === "llm") return summarizeLlmAction(action, providerLabelsByKey, suffix, t);
  if (action.type === "http") return `${action.method ?? "GET"} ${action.url || t("runbooks.runbook.noUrlSet")}${suffix}`;
  if (action.type === "connector") return summarizeConnectorAction(action, connectorDescriptors, suffix, t);
  if (action.type === "external_source") return summarizeExternalSourceAction(action, errorSourceLabelsById, suffix, t);
  return action.title || t("runbooks.runbook.unsupportedAction");
}

export function TypeBadge({ type }: { type: RunbookActionType }) {
  const { t } = useTranslation();
  const { labelKey, icon: Icon, badgeCls } = getActionMeta(type);
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded border px-1.5 py-px text-xs font-medium leading-4",
        badgeCls,
      )}
    >
      <Icon size={11} aria-hidden="true" />
      {t(labelKey)}
    </span>
  );
}

export function createDraftAction(type: RunbookActionType): RunbookActionRecord {
  return { id: crypto.randomUUID(), type, title: "" };
}

/** Whether an AI step can be saved with its model: blank, a placeholder, or one the catalog or the provider knows. */
export function hasValidLlmModel(action: RunbookActionRecord, llmModelOptions: ReadonlyArray<LlmModelOption>): boolean {
  if (action.type !== "llm") return true;
  if (action.llmProviderKey === "cursor") return false;
  if (action.llmModel === undefined || action.llmModel.trim().length === 0 || action.llmProviderKey === "openai_compatible") return true;
  const model = action.llmModel.trim();
  if (/^\{\{[^{}]+\}\}$/.test(model)) return true;
  const resolved = action.llmProviderKey === undefined ? resolveCatalogModel(model) : resolveCatalogModelForProvider(action.llmProviderKey, model);
  if (resolved === undefined) {
    return (
      action.llmProviderKey !== undefined &&
      llmModelOptions.some(
        (option) => option.providerKey === action.llmProviderKey && option.modelId === model,
      )
    );
  }
  return action.llmProviderKey === undefined || action.llmProviderKey === resolved.providerKey;
}

/** Whether an HTTP step sets the same header twice. The two values would be sent as one, which breaks a login. */
export function hasRepeatedHeader(headers: RunbookHttpHeader[] | undefined): boolean {
  const names = (headers ?? []).map((header) => header.key.trim().toLowerCase()).filter((name) => name.length > 0);
  return new Set(names).size < names.length;
}

export function canPersistRunbookAction(
  action: RunbookActionRecord,
  validErrorSourceIds: Set<string>,
  validConnectorActionIdsByConnectorId: Map<string, Set<string>>,
  llmModelOptions: ReadonlyArray<LlmModelOption>,
): boolean {
  if (action.title.trim().length === 0) return false;
  if (action.type === "http" && hasRepeatedHeader(action.headers)) return false;
  if (
    action.type === "external_source" &&
    ((action.query?.trim() ?? "").length === 0 || !validErrorSourceIds.has(action.sourceId ?? ""))
  ) {
    return false;
  }
  if (action.type === "connector") {
    const connectorId = action.connectorId?.trim() ?? "";
    const connectorActionId = action.connectorActionId?.trim() ?? "";
    if (
      connectorId.length === 0 ||
      connectorActionId.length === 0 ||
      validConnectorActionIdsByConnectorId.get(connectorId)?.has(connectorActionId) !== true
    ) {
      return false;
    }
  }
  return validateActionParameters(action.parameters).length === 0 &&
    hasValidLlmModel(action, llmModelOptions) &&
    validateRunbookLogFilterConfig(action.logFilter).length === 0;
}

export function reorderRunbookActions(
  actions: RunbookActionRecord[],
  initialIndex: number,
  index: number,
): RunbookActionRecord[] | null {
  if (
    initialIndex === index ||
    initialIndex < 0 ||
    initialIndex >= actions.length ||
    index < 0 ||
    index >= actions.length
  ) {
    return null;
  }
  const next = actions.slice();
  const [moved] = next.splice(initialIndex, 1);
  next.splice(index, 0, moved);
  return next;
}

export function getRunbookCollapsedActionTitle(action: RunbookActionRecord, t: TranslationFn): ReactNode {
  if (action.title.length > 0) return action.title;
  return <span className="font-normal text-muted-foreground/50">{t("runbooks.runbook.untitledAction")}</span>;
}

function getSourceHelpText(
  isMissingErrorSource: boolean,
  errorSourcesLoading: boolean,
  errorSourceCount: number,
  t: TranslationFn,
): string {
  if (isMissingErrorSource) return t("runbooks.runbook.thePreviouslySelectedSourceNo");
  if (errorSourcesLoading) return t("runbooks.runbook.loadingExistingConnectionsFromSettings");
  if (errorSourceCount === 0) return t("runbooks.runbook.addAnExternalSourceInSettings");
  return t("runbooks.runbook.chooseOneOfTheConnected");
}

function getLlmProviderHint(
  selectableLlmProviderCount: number,
  llmProviderKey: RunbookLlmProviderKey | undefined,
  llmProviderLabelsByKey: Partial<Record<RunbookLlmProviderKey, string>>,
  t: TranslationFn,
): string {
  if (selectableLlmProviderCount === 0) return t("runbooks.runbook.noConfiguredAiProvidersAre");
  if (llmProviderKey !== undefined) {
    return t("runbooks.runbook.thisModelWillRunOn", {
      provider: llmProviderLabelsByKey[llmProviderKey] ?? llmProviderKey,
    });
  }
  return t("runbooks.runbook.ifThisMatchesAConfigured");
}

export function getRunbookActionRenderState(input: {
  action: RunbookActionRecord;
  modelDropdownOpen: boolean;
  validErrorSourceIds: Set<string>;
  validConnectorActionIdsByConnectorId: Map<string, Set<string>>;
  llmModelOptions: ReadonlyArray<LlmModelOption>;
  selectableLlmProviderCount: number;
  llmProviderLabelsByKey: Partial<Record<RunbookLlmProviderKey, string>>;
  errorSourcesLoading: boolean;
  errorSourceCount: number;
  logFilterSamples: Record<string, string>;
  t: TranslationFn;
}): RunbookActionRenderState {
  const { action, t } = input;
  const hasSelectedErrorSource = typeof action.sourceId === "string" && input.validErrorSourceIds.has(action.sourceId);
  const isMissingErrorSource =
    action.type === "external_source" &&
    typeof action.sourceId === "string" &&
    action.sourceId.length > 0 &&
    !hasSelectedErrorSource;
  const logFilterSample = input.logFilterSamples[action.id] ?? "";
  const isGetHttpMethod = (action.method ?? "GET") === "GET";
  const llmProviderHint = getLlmProviderHint(
    input.selectableLlmProviderCount,
    action.llmProviderKey,
    input.llmProviderLabelsByKey,
    t,
  );
  const sourceHelpText = getSourceHelpText(isMissingErrorSource, input.errorSourcesLoading, input.errorSourceCount, t);

  let sourcePlaceholderText = t("runbooks.runbooks.selectAnExternalSource");
  if (input.errorSourcesLoading) sourcePlaceholderText = t("runbooks.runbooks.loadingExternalSources");
  else if (input.errorSourceCount === 0) sourcePlaceholderText = t("runbooks.runbooks.noExternalSourcesConnected");

  return {
    modelBorderClass: input.modelDropdownOpen ? "border-primary/50" : "border-border",
    isMissingErrorSource,
    parameterErrors: validateActionParameters(action.parameters, t),
    logFilterErrors: validateRunbookLogFilterConfig(action.logFilter),
    logFilterPreview: previewRunbookLogFilter(logFilterSample, action.logFilter),
    logFilterSample,
    canSaveAction: canPersistRunbookAction(
      action,
      input.validErrorSourceIds,
      input.validConnectorActionIdsByConnectorId,
      input.llmModelOptions,
    ),
    llmProviderHint,
    headers: action.headers ?? [],
    isGetHttpMethod,
    httpBodyValue: isGetHttpMethod ? "" : (action.body ?? ""),
    httpBodyPlaceholder: t(
      isGetHttpMethod ? "runbooks.runbook.getRequestsDoNotSend" : "runbooks.runbook.optionalRequestBody",
    ),
    sourceSelectValue: isMissingErrorSource ? MISSING_SOURCE_SELECT_VALUE : (action.sourceId ?? ""),
    sourceSelectClass: isMissingErrorSource ? "border-destructive/40" : "border-border focus:border-primary/50",
    sourceHelpClass: isMissingErrorSource ? "text-destructive" : "text-muted-foreground/60",
    sourceHelpText,
    sourcePlaceholderText,
    parameters: action.parameters ?? [],
    logFilterToggleText: t(
      action.logFilter !== undefined ? "runbooks.runbook.removeFilter" : "runbooks.runbook.addFilter",
    ),
  };
}
