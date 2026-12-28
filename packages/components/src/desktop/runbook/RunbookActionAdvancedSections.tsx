import type { ReactNode } from "react";
import { previewRunbookLogFilter } from "@bitsentry-ce/core";

import type {
  GlobalVariable,
  PluginDescriptor,
  RunbookActionParameter,
  RunbookActionRecord,
  RunbookActionType,
} from "../../services";
import { RunbookActionLogFilterSection } from "./RunbookActionLogFilterSection";
import { RunbookActionParametersSection } from "./RunbookActionParametersSection";
import { parseJsonObject } from "./pluginFieldValues";
import { PluginInputJsonRow } from "./RunbookPluginActionFields";
import { StepDisclosure } from "./StepDisclosure";
import type { TranslationFn } from "./types";

const PARAMETER_TYPES = new Set<RunbookActionType>(["shell", "llm", "http", "plugin", "external_source"]);

type RunbookActionAdvancedSectionsProps = {
  action: RunbookActionRecord;
  /** The host's own first row, such as an approval switch. */
  hostRow?: { label: string; isSet: boolean; content: ReactNode };
  /** Left out for a plugin step whose input has its own form. */
  pluginDescriptors?: PluginDescriptor[];
  parameters: RunbookActionParameter[];
  parameterErrors: string[];
  globalVariables: GlobalVariable[];
  logFilterErrors: string[];
  logFilterPreview: ReturnType<typeof previewRunbookLogFilter>;
  logFilterSample: string;
  logFilterToggleText: string;
  onActionChange: (action: RunbookActionRecord) => void;
  onLogFilterSampleChange: (value: string) => void;
  t: TranslationFn;
};

/** The one closed "More" group at the end of an open step. It opens by itself when something in it is set. */
export function RunbookActionAdvancedSections({
  action,
  hostRow,
  pluginDescriptors,
  parameters,
  parameterErrors,
  globalVariables,
  logFilterErrors,
  logFilterPreview,
  logFilterSample,
  logFilterToggleText,
  onActionChange,
  onLogFilterSampleChange,
  t,
}: RunbookActionAdvancedSectionsProps) {
  const takesParameters = PARAMETER_TYPES.has(action.type);
  const pluginAction = pluginDescriptors
    ?.find((plugin) => plugin.id === action.pluginId)
    ?.actions.find((item) => item.id === action.pluginActionId);
  const showsInputJson =
    action.type === "plugin" && pluginDescriptors !== undefined && (pluginAction !== undefined || action.pluginInput !== undefined);
  const inputFields = pluginAction?.fields ?? [];
  const inputJsonInvalid = showsInputJson && inputFields.length > 0 && parseJsonObject(action.pluginInput).error;
  const inputJsonOnly = showsInputJson && inputFields.length === 0 && (action.pluginInput ?? "").length > 0;
  const inputHasUndeclaredKey =
    showsInputJson && Object.keys(parseJsonObject(action.pluginInput).value ?? {}).some((key) => !inputFields.some((field) => field.key === key));

  const labels = hostRow === undefined ? [] : [hostRow.label];
  if (takesParameters) labels.push(t("runbooks.runbook.parameters"), t("runbooks.runbook.logFilter"));
  if (showsInputJson) labels.push(t("runbooks.runbook.pluginInputJson"));
  if (labels.length === 0) return null;

  return (
    <StepDisclosure
      label={t("runbooks.runbook.more")}
      hint={labels.join(", ")}
      labelClassName="text-[13px] font-medium text-foreground"
      initiallyOpen={hostRow?.isSet === true || parameters.length > 0 || action.logFilter !== undefined || inputJsonOnly || inputHasUndeclaredKey}
      keepOpen={inputJsonInvalid || parameterErrors.length > 0 || logFilterErrors.length > 0}
    >
      <div className="mt-3">
        {hostRow?.content}
        {takesParameters && (
          <>
            <RunbookActionParametersSection
              action={action}
              parameters={parameters}
              parameterErrors={parameterErrors}
              globalVariables={globalVariables}
              onActionChange={onActionChange}
              t={t}
            />
            <RunbookActionLogFilterSection
              action={action}
              logFilterErrors={logFilterErrors}
              logFilterPreview={logFilterPreview}
              logFilterSample={logFilterSample}
              logFilterToggleText={logFilterToggleText}
              onActionChange={onActionChange}
              onLogFilterSampleChange={onLogFilterSampleChange}
              t={t}
            />
          </>
        )}
        {showsInputJson && <PluginInputJsonRow action={action} fields={inputFields} onActionChange={onActionChange} t={t} />}
      </div>
    </StepDisclosure>
  );
}
