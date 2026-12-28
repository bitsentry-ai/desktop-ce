import { useRef, useState } from "react";
import type { JsonObject } from "../../json.types";
import { Plus, X } from "../../icons";
import type { PluginDescriptor, PluginFieldDefinition, RunbookActionRecord } from "../../services";
import { SettingsSwitch } from "../../settings/SettingsMasterDetail";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../../ui/dropdown-menu";
import {
  STEP_LINK_CLASS,
  STEP_ROW_CLASS,
  type RunbookActionTypeFieldsProps,
} from "./RunbookActionFieldShared";
import {
  buildFieldTemplateJson,
  hasOnlyBlankFields,
  normalizeJsonForFields,
  omitRecordField,
  parseJsonObject,
  readStructuredFieldStringValue,
  serializeJsonObject,
  updateStructuredFieldRecord,
} from "./pluginFieldValues";
import { RUNBOOK_ADD_ACTION_BUTTON_CLASS } from "./runbookButtonStyles";
import { StepDisclosure } from "./StepDisclosure";
import type { TranslationFn } from "./types";

type RunbookPluginActionFieldsProps = Pick<
  RunbookActionTypeFieldsProps,
  "action" | "pluginDescriptors" | "pluginsLoading" | "pluginCredentialLine" | "onActionChange" | "t"
>;

const FIELD_INPUT_CLASS =
  "w-full rounded-lg border border-border bg-background px-3 py-2 text-xs outline-none transition-colors focus:border-primary/50";
const LABEL_CLASS = "block text-xs font-medium text-muted-foreground";
const GROUP_HEADING_CLASS = "text-[13px] font-medium text-foreground";

function structuredFieldFormatHelp(
  field: PluginFieldDefinition,
  t: TranslationFn,
): string | null {
  if (field.type === "json") return t("runbooks.runbook.pluginStructuredFieldsRawJsonOnly");
  if (field.type === "string_array") return t("common.dataSourcesManager.separateMultipleValues");
  return null;
}

function StructuredFieldInput({
  field,
  label,
  description,
  fieldValue,
  inputId,
  parsedValue,
  t,
  onJsonChange,
}: {
  field: PluginFieldDefinition;
  label: string;
  description: string | undefined;
  fieldValue: string;
  inputId: string;
  parsedValue: JsonObject | null;
  t: TranslationFn;
  onJsonChange: (nextValue: string | undefined) => void;
}) {
  const disabled = parsedValue === null;
  const updateField = (nextValue: string | boolean) => {
    if (parsedValue === null) return;
    onJsonChange(serializeJsonObject(updateStructuredFieldRecord(parsedValue, field, nextValue)));
  };

  if (field.type === "boolean") {
    return <SettingsSwitch id={inputId} checked={fieldValue === "true"} onCheckedChange={updateField} label={label} disabled={disabled} />;
  }
  if (field.type === "string" && field.enumValues !== undefined) {
    return (
      <select
        id={inputId}
        value={fieldValue}
        disabled={disabled}
        onChange={(event) => { updateField(event.target.value); }}
        className={FIELD_INPUT_CLASS}
      >
        {!field.required && <option value="">{t("runbooks.runbook.usePluginDefault")}</option>}
        {field.enumValues.map((value) => <option key={value} value={value}>{value}</option>)}
      </select>
    );
  }
  if (field.type === "string_array" || field.type === "json") {
    const placeholder = field.placeholder ?? description ?? (field.type === "string_array" ? "value-a\nvalue-b" : "{}");
    return (
      <textarea
        id={inputId}
        value={fieldValue}
        disabled={disabled}
        rows={field.type === "json" ? 5 : 3}
        onChange={(event) => { updateField(event.target.value); }}
        placeholder={placeholder}
        className={`${FIELD_INPUT_CLASS} resize-none font-mono`}
      />
    );
  }
  // A saved secret shows as an empty field with dots, so that typing replaces it and never adds to it.
  const savedSecret = fieldValue.startsWith("keyring:v1:");
  const example = field.placeholder ?? description ?? (field.type === "number" ? "0" : undefined);
  let inputType = "text";
  if (field.secret === true) inputType = "password";
  else if (field.type === "number") inputType = "number";
  return (
    <input
      id={inputId}
      type={inputType}
      value={savedSecret ? "" : fieldValue}
      disabled={disabled}
      onChange={(event) => { updateField(event.target.value); }}
      onKeyDown={(event) => { if (savedSecret && (event.key === "Backspace" || event.key === "Delete")) updateField(""); }}
      placeholder={savedSecret ? "••••••••" : example}
      className={FIELD_INPUT_CLASS}
    />
  );
}

/**
 * The declared fields of a plugin action or its credentials. With `hideUnused`, an optional field without a stored
 * value waits behind "Add field"; showing or hiding a field never writes a value by itself.
 */
function PluginFields({
  fields,
  jsonValue,
  idPrefix,
  pluginId,
  hideUnused = false,
  t,
  onJsonChange,
}: {
  fields: PluginFieldDefinition[];
  jsonValue: string | undefined;
  idPrefix: string;
  pluginId: string;
  hideUnused?: boolean;
  t: TranslationFn;
  onJsonChange: (nextValue: string | undefined) => void;
}) {
  const [touchedKeys, setTouchedKeys] = useState<readonly string[]>([]);
  const addedInputId = useRef<string | null>(null);
  if (fields.length === 0) return null;

  const { value: record, error } = parseJsonObject(jsonValue);
  const isShown = (field: PluginFieldDefinition) =>
    !hideUnused || field.required || touchedKeys.includes(field.key) || (record !== null && field.key in record);
  const hiddenFields = fields.filter((field) => !isShown(field));
  const inputIdOf = (field: PluginFieldDefinition) => `plugin-structured-${idPrefix}-${field.key}`;
  const fieldText = (field: PluginFieldDefinition, part: "label" | "description", defaultValue: string) =>
    pluginId.length === 0 ? defaultValue : t(`common.dataSourceFields.${pluginId}.${field.key}.${part}`, { defaultValue });
  const touch = (key: string) => { setTouchedKeys((current) => current.includes(key) ? current : [...current, key]); };
  const clearField = (field: PluginFieldDefinition) => {
    setTouchedKeys((current) => current.filter((key) => key !== field.key));
    if (record !== null && field.key in record) onJsonChange(serializeJsonObject(omitRecordField(record, field.key)));
  };

  return (
    <>
      {error && <p className="text-xs text-foreground">{t("runbooks.runbook.pluginStructuredFieldsInvalidJson")}</p>}
      {fields.filter(isShown).map((field) => {
        const inputId = inputIdOf(field);
        const label = fieldText(field, "label", field.label);
        const description = field.description === undefined ? undefined : fieldText(field, "description", field.description);
        const formatHelp = structuredFieldFormatHelp(field, t);
        const isSwitch = field.type === "boolean";
        const labelElement = (
          <label htmlFor={inputId} title={description} className={isSwitch ? "text-xs text-foreground" : LABEL_CLASS}>
            {label}
            {field.required && hideUnused && " *"}
          </label>
        );
        const input = (
          <StructuredFieldInput
            field={field}
            label={label}
            description={description}
            fieldValue={record === null ? "" : readStructuredFieldStringValue(record, field)}
            inputId={inputId}
            parsedValue={record}
            t={t}
            onJsonChange={(nextValue) => {
              touch(field.key);
              onJsonChange(nextValue);
            }}
          />
        );
        return (
          <div key={field.key} className="space-y-1.5">
            {!isSwitch && labelElement}
            <div className="flex items-center gap-2">
              {isSwitch && (
                <div className="flex min-w-0 flex-1 items-center justify-between gap-3 rounded-lg border border-border px-3 py-2">
                  {labelElement}
                  {input}
                </div>
              )}
              {!isSwitch && input}
              {hideUnused && !field.required && (
                <button
                  type="button"
                  disabled={record === null}
                  aria-label={`${t("common.actions.remove")} ${label}`}
                  title={t("common.actions.remove")}
                  onClick={() => { clearField(field); }}
                  className="inline-flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60 disabled:opacity-50 max-sm:size-11"
                >
                  <X size={14} aria-hidden="true" />
                </button>
              )}
            </div>
            {formatHelp !== null && <p className="text-xs text-muted-foreground/60">{formatHelp}</p>}
          </div>
        );
      })}
      {hiddenFields.length > 0 && (
        <DropdownMenu modal={false}>
          <DropdownMenuTrigger disabled={record === null} className={RUNBOOK_ADD_ACTION_BUTTON_CLASS}>
            <Plus size={14} aria-hidden="true" />
            {t("runbooks.runbook.addField")}
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="start"
            className="max-h-72 overflow-y-auto"
            // The menu is drawn outside the step, and a press outside the step closes it.
            onMouseDown={(event) => { event.stopPropagation(); }}
            onCloseAutoFocus={(event) => {
              if (addedInputId.current === null) return;
              event.preventDefault();
              document.getElementById(addedInputId.current)?.focus();
              addedInputId.current = null;
            }}
          >
            {hiddenFields.map((field) => (
              <DropdownMenuItem
                key={field.key}
                onSelect={() => {
                  addedInputId.current = inputIdOf(field);
                  touch(field.key);
                  // A missing switch runs as the plugin's default, so adding it stores that default: adding a field never changes a run.
                  if (field.type === "boolean" && record !== null) onJsonChange(serializeJsonObject(updateStructuredFieldRecord(record, field, field.defaultValue === true)));
                }}
              >
                {fieldText(field, "label", field.label)}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </>
  );
}

function PluginJsonEditor({ label, fields, value, rows, placeholder, t, onChange }: {
  label: string;
  fields: PluginFieldDefinition[];
  value: string | undefined;
  rows: number;
  placeholder: string;
  t: TranslationFn;
  onChange: (nextValue: string | undefined) => void;
}) {
  return (
    <div className="space-y-2">
      <textarea
        aria-label={label}
        value={value ?? ""}
        onChange={(event) => { onChange(event.target.value); }}
        rows={rows}
        placeholder={placeholder}
        className="w-full resize-none rounded-lg border border-border bg-muted/30 px-3 py-2 font-mono text-xs outline-none transition-colors focus:border-primary/50"
      />
      <div className="flex items-start justify-between gap-3 text-xs text-muted-foreground/60">
        <p className="min-w-0 [overflow-wrap:anywhere]">{t("runbooks.runbook.pluginAuthJsonHelp")}</p>
        {fields.length > 0 && (
          <button type="button" onClick={() => { onChange(buildFieldTemplateJson(fields)); }} className={STEP_LINK_CLASS}>
            {t("runbooks.runbook.fillTemplate")}
          </button>
        )}
      </div>
    </div>
  );
}

/** The raw input of a plugin step, as one row of the "More" group. */
export function PluginInputJsonRow({ action, fields, onActionChange, t }: {
  action: RunbookActionRecord;
  fields: PluginFieldDefinition[];
  onActionChange: (action: RunbookActionRecord) => void;
  t: TranslationFn;
}) {
  const label = t("runbooks.runbook.pluginInputJson");
  return (
    <div className={`${STEP_ROW_CLASS} space-y-2`}>
      <span>{label}</span>
      <PluginJsonEditor
        label={label}
        fields={fields}
        value={action.pluginInput}
        rows={6}
        placeholder={t("runbooks.runbook.pluginInputJsonPlaceholder")}
        t={t}
        onChange={(pluginInput) => { onActionChange({ ...action, pluginInput }); }}
      />
    </div>
  );
}

function PluginCredentials({ action, plugin, onActionChange, t }: {
  action: RunbookActionRecord;
  plugin: PluginDescriptor | undefined;
  onActionChange: (action: RunbookActionRecord) => void;
  t: TranslationFn;
}) {
  const fields = plugin?.auth.fields ?? [];
  const jsonLabel = t("runbooks.runbook.pluginAuthJson");
  const notes: string[] = [];
  if (fields.length > 0) notes.push(t("runbooks.runbook.savedPluginAuthMergedAtExecution"));
  if (action.pluginAuth?.includes("keyring:v1:") === true) notes.push(t("runbooks.runbook.savedSecretHelp"));
  const onJsonChange = (pluginAuth: string | undefined) => { onActionChange({ ...action, pluginAuth }); };
  return (
    <StepDisclosure
      label={t("runbooks.runbook.pluginAuthFields")}
      labelClassName={GROUP_HEADING_CLASS}
      initiallyOpen={!hasOnlyBlankFields(fields, action.pluginAuth)}
    >
      <div className="mt-3 space-y-3">
        <PluginFields fields={fields} jsonValue={action.pluginAuth} idPrefix="auth" pluginId={plugin?.id ?? ""} t={t} onJsonChange={onJsonChange} />
        {notes.length > 0 && <p className="text-xs text-muted-foreground">{notes.join(" ")}</p>}
        <StepDisclosure
          label={jsonLabel}
          labelClassName="text-xs font-medium text-muted-foreground hover:text-foreground"
          initiallyOpen={fields.length > 0 ? parseJsonObject(action.pluginAuth).error : (action.pluginAuth ?? "").length > 0}
        >
          <div className="mt-2">
            <PluginJsonEditor
              label={jsonLabel}
              fields={fields}
              value={action.pluginAuth}
              rows={4}
              placeholder={t("runbooks.runbook.pluginAuthJsonPlaceholder")}
              t={t}
              onChange={onJsonChange}
            />
          </div>
        </StepDisclosure>
      </div>
    </StepDisclosure>
  );
}

const actionOptionValue = (pluginId = "", pluginActionId = "") => `${pluginId}/${pluginActionId}`;

function IntegrationActionSelect({ action, pluginDescriptors, pluginsLoading, onActionChange, t }: Omit<RunbookPluginActionFieldsProps, "pluginCredentialLine">) {
  const options = pluginDescriptors.flatMap((plugin) => plugin.actions.map((pluginAction) => ({
    value: actionOptionValue(plugin.id, pluginAction.id),
    label: `${plugin.name} › ${pluginAction.title}`,
    plugin,
    pluginAction,
  })));
  const value = actionOptionValue(action.pluginId, action.pluginActionId);
  const selected = options.find((option) => option.value === value);
  const selectId = `integration-action-${action.id}`;

  let unselectedLabel = t("runbooks.runbook.selectAPluginAction");
  if (pluginsLoading) unselectedLabel = t("runbooks.runbook.loadingPlugins");
  else if ((action.pluginId ?? "").length > 0) {
    const plugin = pluginDescriptors.find((item) => item.id === action.pluginId);
    unselectedLabel = `${plugin?.name ?? action.pluginId ?? ""} › ${action.pluginActionId ?? unselectedLabel}`;
  } else if (options.length === 0) unselectedLabel = t("runbooks.runbook.noPluginsAvailable");

  return (
    <div>
      <label htmlFor={selectId} className={`mb-1.5 ${LABEL_CLASS}`}>{t("runbooks.runbook.pluginAction")}</label>
      <div className="flex flex-col items-start gap-2 sm:flex-row sm:items-center sm:gap-3">
        <select
          id={selectId}
          title={selected?.pluginAction.description}
          value={value}
          disabled={pluginsLoading || options.length === 0}
          onChange={(event) => {
            const next = options.find((option) => option.value === event.target.value);
            if (next === undefined) return;
            let { pluginAuth } = action;
            if (next.plugin.id !== action.pluginId) pluginAuth = normalizeJsonForFields(next.plugin.auth.fields, pluginAuth);
            onActionChange({
              ...action,
              pluginId: next.plugin.id,
              pluginActionId: next.pluginAction.id,
              pluginInput: normalizeJsonForFields(next.pluginAction.fields, action.pluginInput),
              pluginAuth,
            });
          }}
          className={`${FIELD_INPUT_CLASS} w-full min-w-0 sm:w-auto sm:flex-1`}
        >
          {selected === undefined && <option value={value} disabled>{unselectedLabel}</option>}
          {options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
        </select>
        {selected !== undefined && (
          <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground">
            {t("runbooks.runbook.pluginRiskLevel")}: {selected.pluginAction.riskLevel}
          </span>
        )}
      </div>
    </div>
  );
}

export function RunbookPluginActionFields({
  action,
  pluginDescriptors,
  pluginsLoading,
  pluginCredentialLine,
  onActionChange,
  t,
}: RunbookPluginActionFieldsProps) {
  const plugin = pluginDescriptors.find((item) => item.id === action.pluginId);
  const fields = plugin?.actions.find((item) => item.id === action.pluginActionId)?.fields ?? [];

  return (
    <div className="space-y-4">
      <IntegrationActionSelect action={action} pluginDescriptors={pluginDescriptors} pluginsLoading={pluginsLoading} onActionChange={onActionChange} t={t} />
      {pluginCredentialLine ?? ((plugin !== undefined || action.pluginAuth !== undefined) && (
        <PluginCredentials key={`auth:${plugin?.id ?? ""}`} action={action} plugin={plugin} onActionChange={onActionChange} t={t} />
      ))}
      <PluginFields
        key={`input:${action.pluginId ?? ""}:${action.pluginActionId ?? ""}`}
        fields={fields}
        jsonValue={action.pluginInput}
        idPrefix="input"
        pluginId={plugin?.id ?? ""}
        hideUnused
        t={t}
        onJsonChange={(pluginInput) => { onActionChange({ ...action, pluginInput }); }}
      />
    </div>
  );
}
