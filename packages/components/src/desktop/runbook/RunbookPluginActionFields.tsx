import type { JsonObject, JsonValue } from '../../json.types'
import type { ReactNode } from "react";
import { cn } from "../../lib/utils";
import type { PluginActionDefinition, PluginFieldDefinition } from "../../services";
import type { RunbookActionTypeFieldsProps } from "./RunbookActionFieldShared";
import { StepDisclosure } from "./StepDisclosure";

type RunbookPluginActionFieldsProps = Pick<
  RunbookActionTypeFieldsProps,
  "action" | "pluginDescriptors" | "pluginOptions" | "pluginsLoading" | "onActionChange" | "t"
>;

const FIELD_INPUT_CLASS =
  "w-full rounded-lg border border-border bg-background px-3 py-2 text-xs outline-none transition-colors focus:border-primary/50";
const LABEL_CLASS = "block text-xs font-medium text-muted-foreground";
const GROUP_HEADING_CLASS = "text-sm font-medium text-foreground";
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

function hasOnlyBlankFields(fields: PluginFieldDefinition[], rawJson: string | undefined): boolean {
  const { value } = parseJsonObject(rawJson);
  if (value === null) return false;
  return Object.entries(value).every(([key, item]) => {
    if (item === "") return true;
    const field = fields.find((candidate) => candidate.key === key);
    if (field === undefined) return false;
    const blank = field.defaultValue ?? DEFAULT_REQUIRED_VALUE.get(field.type);
    return JSON.stringify(item) === JSON.stringify(blank);
  });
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

function structuredFieldFormatHelp(
  field: PluginFieldDefinition,
  t: RunbookPluginActionFieldsProps["t"],
): string | null {
  if (field.type === "json") return t("runbooks.runbook.pluginStructuredFieldsRawJsonOnly");
  if (field.type === "string_array") return t("common.dataSourcesManager.separateMultipleValues");
  return null;
}

function StructuredFieldInput({
  field,
  description,
  fieldValue,
  inputId,
  parsedValue,
  t,
  onJsonChange,
}: {
  field: PluginFieldDefinition;
  description: string | undefined;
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
  credentials = false,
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
  footer?: ReactNode;
  credentials?: boolean;
  t: RunbookPluginActionFieldsProps["t"];
  onJsonChange: (nextValue: string | undefined) => void;
}) {
  const parsed = fields.length > 0 ? parseJsonObject(jsonValue) : null;

  const content = (
    <>
      {parsed?.error === true && (
        <p className="text-xs text-foreground">{t("runbooks.runbook.pluginStructuredFieldsInvalidJson")}</p>
      )}
      {parsed !== null && fields.map((field) => {
        const inputId = `plugin-structured-${fieldsLabel}-${field.key}`;
        const fieldText = (part: "label" | "description", defaultValue: string) =>
          pluginId.length === 0 ? defaultValue : t(`common.dataSourceFields.${pluginId}.${field.key}.${part}`, { defaultValue });
        const description = field.description === undefined ? undefined : fieldText("description", field.description);
        const formatHelp = structuredFieldFormatHelp(field, t);
        return (
          <div key={field.key} className="space-y-1.5">
            <label
              htmlFor={inputId}
              title={description}
              className={LABEL_CLASS}
            >
              {fieldText("label", field.label)}
              {field.required && !credentials && " *"}
            </label>
            <StructuredFieldInput
              field={field}
              description={description}
              fieldValue={parsed.value === null ? "" : readStructuredFieldStringValue(parsed.value, field)}
              inputId={inputId}
              parsedValue={parsed.value}
              t={t}
              onJsonChange={onJsonChange}
            />
            {formatHelp !== null && <p className="text-xs text-muted-foreground/60">{formatHelp}</p>}
          </div>
        );
      })}
      {footer}
      <StepDisclosure
        label={jsonLabel}
        labelClassName="text-xs font-medium text-muted-foreground hover:text-foreground"
        initiallyOpen={parsed?.error ?? (jsonValue ?? "").length > 0}
      >
        <textarea
          aria-label={jsonLabel}
          value={jsonValue ?? ""}
          onChange={(event) => { onJsonChange(event.target.value); }}
          rows={rows}
          placeholder={jsonPlaceholder}
          className="mt-2 w-full resize-none rounded-lg border border-border bg-muted/30 px-3 py-2 font-mono text-xs outline-none transition-colors focus:border-primary/50"
        />
        <div className="mt-1 flex items-start justify-between gap-3 text-xs text-muted-foreground/60">
          <p className="min-w-0 [overflow-wrap:anywhere]">{t("runbooks.runbook.pluginAuthJsonHelp")}</p>
          {fields.length > 0 && (
            <button
              type="button"
              onClick={() => { onJsonChange(template); }}
              className="shrink-0 text-muted-foreground transition-colors hover:text-foreground"
            >
              {t("runbooks.runbook.fillTemplate")}
            </button>
          )}
        </div>
      </StepDisclosure>
    </>
  );

  if (credentials) {
    return (
      <StepDisclosure label={fieldsLabel} labelClassName={GROUP_HEADING_CLASS} initiallyOpen={!hasOnlyBlankFields(fields, jsonValue)}>
        <div className="mt-3 space-y-3">{content}</div>
      </StepDisclosure>
    );
  }
  return (
    <div className="space-y-3">
      <p className={GROUP_HEADING_CLASS}>{fieldsLabel}</p>
      {content}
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

  const authNotes: string[] = [];
  if (authFields.length > 0) authNotes.push(t("runbooks.runbook.savedPluginAuthMergedAtExecution"));
  if (action.pluginAuth?.includes("keyring:v1:") === true) authNotes.push(t("runbooks.runbook.savedSecretHelp"));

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
          title={selectedPlugin?.description}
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
          <p className="mt-1.5 text-xs text-muted-foreground/80" title={selectedAction.description}>
            {t("runbooks.runbook.pluginRiskLevel")}: {selectedAction.riskLevel}
          </p>
        )}
      </div>

      {(selectedPlugin !== undefined || action.pluginAuth !== undefined) && (
        <PluginJsonSection
          key={`auth:${selectedPlugin?.id ?? ""}`}
          credentials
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
          footer={authNotes.length > 0 && <p className="text-xs text-muted-foreground">{authNotes.join(" ")}</p>}
        />
      )}

      {(selectedAction !== undefined || action.pluginInput !== undefined) && (
        <PluginJsonSection
          key={`input:${action.pluginId ?? ""}:${action.pluginActionId ?? ""}`}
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
        />
      )}
    </div>
  );
}
