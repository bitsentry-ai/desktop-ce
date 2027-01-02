import type { ReactNode } from "react";
import { previewRunbookLogFilter } from "@bitsentry-ce/core";

import type {
  GlobalVariable,
  ConnectorDescriptor,
  RunbookActionParameter,
  RunbookActionRecord,
  RunbookActionType,
} from "../../services";
import { RunbookActionLogFilterSection } from "./RunbookActionLogFilterSection";
import { RunbookActionParametersSection } from "./RunbookActionParametersSection";
import { parseJsonObject } from "./connectorFieldValues";
import { ConnectorInputJsonRow } from "./RunbookConnectorActionFields";
import { StepDisclosure } from "./StepDisclosure";
import type { TranslationFn } from "./types";

const PARAMETER_TYPES = new Set<RunbookActionType>(["shell", "llm", "http", "connector", "external_source"]);

type RunbookActionAdvancedSectionsProps = {
  action: RunbookActionRecord;
  /** The host's own first row, such as an approval switch. */
  hostRow?: { label: string; isSet: boolean; content: ReactNode };
  /** Left out for a connector step whose input has its own form. */
  connectorDescriptors?: ConnectorDescriptor[];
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
  connectorDescriptors,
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
  const connectorAction = connectorDescriptors
    ?.find((connector) => connector.id === action.connectorId)
    ?.actions.find((item) => item.id === action.connectorActionId);
  const showsInputJson =
    action.type === "connector" && connectorDescriptors !== undefined && (connectorAction !== undefined || action.connectorInput !== undefined);
  const inputFields = connectorAction?.fields ?? [];
  const inputJsonInvalid = showsInputJson && inputFields.length > 0 && parseJsonObject(action.connectorInput).error;
  const inputJsonOnly = showsInputJson && inputFields.length === 0 && (action.connectorInput ?? "").length > 0;
  const inputHasUndeclaredKey =
    showsInputJson && Object.keys(parseJsonObject(action.connectorInput).value ?? {}).some((key) => !inputFields.some((field) => field.key === key));

  const labels = hostRow === undefined ? [] : [hostRow.label];
  if (takesParameters) labels.push(t("runbooks.runbook.parameters"), t("runbooks.runbook.logFilter"));
  if (showsInputJson) labels.push(t("runbooks.runbook.connectorInputJson"));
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
        {showsInputJson && <ConnectorInputJsonRow action={action} fields={inputFields} onActionChange={onActionChange} t={t} />}
      </div>
    </StepDisclosure>
  );
}
