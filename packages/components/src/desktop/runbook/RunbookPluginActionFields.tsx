import type { JsonObject, JsonValue } from '../../json.types'
import type { ReactNode } from "react";
import { cn } from "../../lib/utils";
import type { PluginActionDefinition, PluginFieldDefinition } from "../../services";
import type { RunbookActionTypeFieldsProps } from "./RunbookActionFieldShared";

type RunbookPluginActionFieldsProps = Pick<
  RunbookActionTypeFieldsProps,
  "action" | "pluginDescriptors" | "pluginOptions" | "pluginsLoading" | "onActionChange" | "t"
>;

const FIELD_INPUT_CLASS =
  "w-full rounded-lg border border-border bg-background px-3 py-2 text-xs outline-none transition-colors focus:border-primary/50";
const LABEL_CLASS = "block text-xs font-medium uppercase tracking-wide text-muted-foreground/60";
const DEFAULT_REQUIRED_VALUE = new Map<string, JsonValue>([
  ["number", 0],
  ["boolean", false],
  ["json", {}],
  ["string_array", []],
]);

interface ParsedJsonObject {
  value: JsonObject | null;
  error: boolean;
}

function describePluginFields(fields: PluginFieldDefinition[], t: RunbookPluginActionFieldsProps["t"]): string {
  if (fields.length === 0) return t("runbooks.runbook.noPluginFieldsDeclared");
  const reqSuffix = t("runbooks.runbook.required").toLowerCase();
  return fields.map((field) => (field.required ? `${field.key} ${reqSuffix}` : field.key)).join(", ");
}

function buildFieldTemplateJson(fields: PluginFieldDefinition[]): string | undefined {
  const template: JsonObject = {};
  for (const field of fields) {
    let value: JsonValue | undefined;
    if (field.defaultValue !== undefined) value = field.defaultValue as JsonValue;
    else if (field.required) value = DEFAULT_REQUIRED_VALUE.get(field.type) ?? "";
    if (value !== undefined) template[field.key] = value;
  }
  return Object.keys(template).length === 0 ? undefined : JSON.stringify(template, null, 2);
}

function parseJsonObject(raw: string | undefined): ParsedJsonObject {
  if (raw === undefined || raw.trim().length === 0) return { value: {}, error: false };
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return { value: null, error: true };
    return { value: parsed as JsonObject, error: false };
  } catch {
    return { value: null, error: true };
  }
}

function serializeJsonObject(value: JsonObject): string | undefined {
  return Object.keys(value).length === 0 ? undefined : JSON.stringify(value, null, 2);
}

function normalizeJsonForFields(fields: PluginFieldDefinition[], rawJson: string | undefined): string | undefined {
  const parsed = parseJsonObject(rawJson);
  const nextValue: JsonObject = {};
  for (const field of fields) {
    if (parsed.value !== null && field.key in parsed.value) {
      nextValue[field.key] = parsed.value[field.key];
    } else if (field.defaultValue !== undefined) {
      nextValue[field.key] = field.defaultValue as JsonValue;
    }
  }
  return serializeJsonObject(nextValue);
}

function readStructuredFieldStringValue(record: JsonObject, field: PluginFieldDefinition): string {
  const raw = record[field.key];
  if (field.type === "number") return typeof raw === "number" && Number.isFinite(raw) ? String(raw) : "";
  if (field.type === "boolean") return raw === true ? "true" : "false";
  if (field.type === "string_array") {
    return Array.isArray(raw) ? raw.filter((item): item is string => typeof item === "string").join("\n") : "";
  }
  if (field.type === "json") return raw === undefined ? "" : JSON.stringify(raw, null, 2);
  return typeof raw === "string" ? raw : "";
}

function omitRecordField(record: JsonObject, keyToRemove: string): JsonObject {
  return Object.fromEntries(Object.entries(record).filter(([key]) => key !== keyToRemove));
}

type StructuredFieldUpdate = { kind: "set"; value: JsonValue } | { kind: "omit" } | { kind: "keep" };

function parseStructuredFieldUpdate(
  field: PluginFieldDefinition,
  nextValue: string,
): StructuredFieldUpdate {
  if (field.type === "number") {
    if (nextValue.trim().length === 0) return { kind: "omit" };
    const numeric = Number(nextValue);
    return Number.isFinite(numeric) ? { kind: "set", value: numeric } : { kind: "keep" };
  }
  if (field.type === "string_array") {
    const items = nextValue.split(/\r?\n|,/).map((entry) => entry.trim()).filter((entry) => entry.length > 0);
    return items.length === 0 ? { kind: "omit" } : { kind: "set", value: items };
  }
  if (field.type === "json") {
    if (nextValue.trim().length === 0) return { kind: "omit" };
    try {
      return { kind: "set", value: JSON.parse(nextValue) as JsonValue };
    } catch {
      return { kind: "keep" };
    }
  }
  return nextValue.length === 0 && !field.required ? { kind: "omit" } : { kind: "set", value: nextValue };
}

function updateStructuredFieldRecord(
  record: JsonObject,
  field: PluginFieldDefinition,
  nextValue: string | boolean,
): JsonObject {
  if (field.type === "boolean") return { ...record, [field.key]: nextValue };
  if (typeof nextValue !== "string") return omitRecordField(record, field.key);
  const update = parseStructuredFieldUpdate(field, nextValue);
  if (update.kind === "keep") return record;
  if (update.kind === "omit") return omitRecordField(record, field.key);
  return { ...record, [field.key]: update.value };
}

function readStructuredFieldDescription(
  field: PluginFieldDefinition,
  pluginId: string,
  rawJsonOnlyText: string,
  t: RunbookPluginActionFieldsProps["t"],
): string {
  if (field.description !== undefined) {
    if (pluginId.length === 0) return field.description;
    return t(`common.dataSourceFields.${pluginId}.${field.key}.description`, { defaultValue: field.description });
  }
  if (field.type === "json") return rawJsonOnlyText;
  if (field.type === "string_array") return t("common.dataSourcesManager.separateMultipleValues");
  return "";
}

function StructuredFieldInput({
  field,
  fieldValue,
  inputId,
  parsedValue,
  t,
  onJsonChange,
}: {
  field: PluginFieldDefinition;
  fieldValue: string;
  inputId: string;
  parsedValue: JsonObject | null;
  t: RunbookPluginActionFieldsProps["t"];
  onJsonChange: (nextValue: string | undefined) => void;
}) {
  const disabled = parsedValue === null;
  const updateField = (nextValue: string | boolean) => {
    if (parsedValue === null) return;
    onJsonChange(serializeJsonObject(updateStructuredFieldRecord(parsedValue, field, nextValue)));
  };

  if (field.type === "boolean") {
    return (
      <select
        id={inputId}
        value={fieldValue}
        disabled={disabled}
        onChange={(event) => { updateField(event.target.value === "true"); }}
        className={FIELD_INPUT_CLASS}
      >
        <option value="false">false</option>
        <option value="true">true</option>
      </select>
    );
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
    const placeholder = field.placeholder ?? (field.type === "string_array" ? "value-a\nvalue-b" : "{}");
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
  const example = field.placeholder ?? (field.type === "number" ? "0" : undefined);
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

function PluginJsonSection({
  fields,
  jsonValue,
  fieldsLabel,
  jsonLabel,
  jsonPlaceholder,
  rows,
  pluginId,
  template,
  footer,
  t,
  onJsonChange,
}: {
  fields: PluginFieldDefinition[];
  jsonValue: string | undefined;
  fieldsLabel: string;
  jsonLabel: string;
  jsonPlaceholder: string;
  rows: number;
  pluginId: string;
  template: string | undefined;
  footer: ReactNode;
  t: RunbookPluginActionFieldsProps["t"];
  onJsonChange: (nextValue: string | undefined) => void;
}) {
  const parsed = fields.length > 0 ? parseJsonObject(jsonValue) : null;
  const rawJsonOnlyText = t("runbooks.runbook.pluginStructuredFieldsRawJsonOnly");

  return (
    <div>
      {parsed !== null && (
        <div className="space-y-3 rounded-lg border border-border bg-muted/20 px-3 py-3">
          <div>
            <p className={LABEL_CLASS}>{fieldsLabel}</p>
            <p className="mt-1 text-xs text-muted-foreground/70">{t("runbooks.runbook.pluginStructuredFieldsHelp")}</p>
          </div>
          {parsed.error && (
            <div className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-foreground">
              {t("runbooks.runbook.pluginStructuredFieldsInvalidJson")}
            </div>
          )}
          {fields.map((field) => {
            const inputId = `plugin-structured-${fieldsLabel}-${field.key}`;
            const labelText =
              pluginId.length === 0 ? field.label : t(`common.dataSourceFields.${pluginId}.${field.key}.label`, { defaultValue: field.label });
            return (
              <div key={field.key} className="space-y-1.5">
                <label htmlFor={inputId} className={LABEL_CLASS}>
                  {labelText}
                  {field.required && " *"}
                </label>
                <StructuredFieldInput
                  field={field}
                  fieldValue={parsed.value === null ? "" : readStructuredFieldStringValue(parsed.value, field)}
                  inputId={inputId}
                  parsedValue={parsed.value}
                  t={t}
                  onJsonChange={onJsonChange}
                />
                <p className="text-xs text-muted-foreground/60">
                  {readStructuredFieldDescription(field, pluginId, rawJsonOnlyText, t)}
                </p>
              </div>
            );
          })}
        </div>
      )}
      <div className="mb-1.5 flex items-center justify-between gap-3">
        <label className={LABEL_CLASS}>{jsonLabel}</label>
        {fields.length > 0 && (
          <button
            type="button"
            onClick={() => { onJsonChange(template); }}
            className="rounded-md border border-border px-2 py-1 text-xs font-medium uppercase tracking-wide text-muted-foreground transition-colors hover:bg-muted/40"
          >
            {t("runbooks.runbook.fillTemplate")}
          </button>
        )}
      </div>
      <textarea
        value={jsonValue ?? ""}
        onChange={(event) => { onJsonChange(event.target.value); }}
        rows={rows}
        placeholder={jsonPlaceholder}
        className="w-full resize-none rounded-lg border border-border bg-muted/30 px-3 py-2 font-mono text-xs outline-none transition-colors focus:border-primary/50"
      />
      {footer}
    </div>
  );
}

function resolvePluginActionSelection(
  actions: PluginActionDefinition[],
  currentActionId: string | undefined,
): PluginActionDefinition | null {
  if (currentActionId !== undefined && currentActionId.length > 0) {
    const preserved = actions.find((pluginAction) => pluginAction.id === currentActionId);
    if (preserved !== undefined) return preserved;
  }
  return actions[0] ?? null;
}

export function RunbookPluginActionFields({
  action,
  pluginDescriptors,
  pluginOptions,
  pluginsLoading,
  onActionChange,
  t,
}: RunbookPluginActionFieldsProps) {
  const selectedPlugin = pluginDescriptors.find((plugin) => plugin.id === action.pluginId);
  const pluginActions = selectedPlugin?.actions ?? [];
  const selectedAction = pluginActions.find((pluginAction) => pluginAction.id === action.pluginActionId);
  const authFields = selectedPlugin?.auth.fields ?? [];
  const inputFields = selectedAction?.fields ?? [];

  let pluginPlaceholder = t("runbooks.runbook.selectAPlugin");
  if (pluginsLoading) pluginPlaceholder = t("runbooks.runbook.loadingPlugins");
  else if (pluginOptions.length === 0) pluginPlaceholder = t("runbooks.runbook.noPluginsAvailable");

  let actionPlaceholder = t("runbooks.runbook.selectAPluginAction");
  if (selectedPlugin === undefined) actionPlaceholder = t("runbooks.runbook.selectAPlugin");
  else if (pluginActions.length === 0) actionPlaceholder = t("runbooks.runbook.noPluginActionsAvailable");

  return (
    <div className="space-y-3">
      <div>
        <label className={`mb-1.5 ${LABEL_CLASS}`}>{t("runbooks.runbook.plugin")}</label>
        <select
          value={action.pluginId ?? ""}
          disabled={pluginsLoading || pluginOptions.length === 0}
          onChange={(event) => {
            const pluginId = event.target.value.trim();
            if (pluginId.length === 0) {
              onActionChange({
                ...action,
                pluginId: undefined,
                pluginActionId: undefined,
                pluginInput: undefined,
                pluginAuth: undefined,
              });
              return;
            }
            const nextPlugin = pluginDescriptors.find((plugin) => plugin.id === pluginId);
            const nextAction = resolvePluginActionSelection(nextPlugin?.actions ?? [], action.pluginActionId?.trim());
            onActionChange({
              ...action,
              pluginId,
              pluginActionId: nextAction?.id,
              pluginInput: normalizeJsonForFields(nextAction?.fields ?? [], action.pluginInput),
              pluginAuth: normalizeJsonForFields(nextPlugin?.auth.fields ?? [], action.pluginAuth),
            });
          }}
          className={FIELD_INPUT_CLASS}
        >
          <option value="" disabled>{pluginPlaceholder}</option>
          {pluginOptions.map((plugin) => <option key={plugin.id} value={plugin.id}>{plugin.label}</option>)}
        </select>
        {selectedPlugin !== undefined && (
          <p className="mt-1.5 text-xs text-muted-foreground/60">{selectedPlugin.description}</p>
        )}
      </div>

      <div>
        <label className={`mb-1.5 ${LABEL_CLASS}`}>{t("runbooks.runbook.pluginAction")}</label>
        <select
          value={action.pluginActionId ?? ""}
          disabled={selectedPlugin === undefined || pluginActions.length === 0}
          onChange={(event) => {
            const pluginActionId = event.target.value.trim();
            if (pluginActionId.length === 0) {
              onActionChange({ ...action, pluginActionId: undefined, pluginInput: undefined });
              return;
            }
            const nextFields = pluginActions.find((item) => item.id === pluginActionId)?.fields ?? [];
            onActionChange({
              ...action,
              pluginActionId,
              pluginInput: normalizeJsonForFields(nextFields, action.pluginInput),
            });
          }}
          className={cn(
            "w-full rounded-lg border bg-background px-3 py-2 text-xs outline-none transition-colors",
            selectedPlugin === undefined ? "border-border/60 text-muted-foreground/60" : "border-border focus:border-primary/50",
          )}
        >
          <option value="" disabled>{actionPlaceholder}</option>
          {pluginActions.map((pluginAction) => (
            <option key={pluginAction.id} value={pluginAction.id}>{pluginAction.title}</option>
          ))}
        </select>
        {selectedAction !== undefined && (
          <div className="mt-1.5 rounded-lg border border-border bg-muted/20 px-3 py-2 text-xs text-muted-foreground/80">
            <p>{selectedAction.description}</p>
            <p className="mt-1">
              {t("runbooks.runbook.pluginRiskLevel")}: <span className="font-medium uppercase">
                {selectedAction.riskLevel}
              </span>
            </p>
            <p className="mt-1">
              {t("runbooks.runbook.pluginInputFields")}: {describePluginFields(selectedAction.fields, t)}
            </p>
          </div>
        )}
      </div>

      <PluginJsonSection
        fields={authFields}
        jsonValue={action.pluginAuth}
        fieldsLabel={t("runbooks.runbook.pluginAuthFields")}
        jsonLabel={t("runbooks.runbook.pluginAuthJson")}
        jsonPlaceholder={t("runbooks.runbook.pluginAuthJsonPlaceholder")}
        rows={4}
        pluginId={selectedPlugin?.id ?? ""}
        template={buildFieldTemplateJson(authFields)}
        t={t}
        onJsonChange={(nextValue) => { onActionChange({ ...action, pluginAuth: nextValue }); }}
        footer={
          <>
            <p className="mt-1.5 text-xs text-muted-foreground/60">
              {t("runbooks.runbook.pluginAuthJsonHelp")}{" "}
              {action.pluginAuth?.includes("keyring:v1:") === true && t("runbooks.runbook.savedSecretHelp")}{" "}
              {selectedPlugin !== undefined && (
                <>
                  {t("runbooks.runbook.pluginAuthFields")}: {describePluginFields(authFields, t)}
                </>
              )}
            </p>
            {authFields.length > 0 && (
              <p className="mt-1 text-xs text-muted-foreground/60">
                {t("runbooks.runbook.savedPluginAuthMergedAtExecution")}
              </p>
            )}
          </>
        }
      />

      <PluginJsonSection
        fields={inputFields}
        jsonValue={action.pluginInput}
        fieldsLabel={t("runbooks.runbook.pluginInputFields")}
        jsonLabel={t("runbooks.runbook.pluginInputJson")}
        jsonPlaceholder={t("runbooks.runbook.pluginInputJsonPlaceholder")}
        rows={6}
        pluginId={selectedPlugin?.id ?? ""}
        template={buildFieldTemplateJson(inputFields)}
        t={t}
        onJsonChange={(nextValue) => { onActionChange({ ...action, pluginInput: nextValue }); }}
        footer={<p className="mt-1.5 text-xs text-muted-foreground/60">{t("runbooks.runbook.pluginInputJsonHelp")}</p>}
      />
    </div>
  );
}
