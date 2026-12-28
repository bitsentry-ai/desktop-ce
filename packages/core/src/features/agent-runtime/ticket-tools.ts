import { isJsonObject, jsonObjectSchema, jsonValueSchema } from "../../shared/json";
import type { JsonObject } from "../../shared/json";
import { z } from "zod";
import type { HostToolContext } from "./host-tools";
import { runIntegrationTool } from "./integration-tools";
import { customerReportOrigin, isItopParentTicketClass, itopPublicLogFields, itopTicketMappingFor, sameItopClass, ticketWriteOperationSchema, type ItopTicketMapping } from "../plugins/itop-ticket-mapping";
import { readItopTicketState } from "../plugins/read-itop-ticket-state";
import { resolveTicketLookups } from "./resolve-ticket-lookups";
import { refuseUnfilledPublicLogPlaceholders } from "./refuse-unfilled-public-log-placeholders";
import { customerReportCorrected, customerReportProvenance, type CustomerReport } from "../plugins/customer-reports";
import type { ToolResult } from "./types";
import type { IntegrationResource } from "../plugins/integration-resources";

const itopAttributeName = /^[A-Za-z]\w*$/;

export const ticketOperationToolSchema = z.object({
  connectionId: z.uuid(),
  operation: z.enum(["create", "search", "read", "acknowledge", "assign", "internal_log", "public_log", "resolve", "close"]),
  class: z.string().regex(/^[A-Za-z]\w*$/).max(100).optional().describe("iTop class, such as UserRequest, Incident, Problem or Change. Defaults to the class the connection maps, or UserRequest. Leave it out unless the engineer names the class."),
  ticketId: z.string().min(1).max(100).optional().describe("Numeric external ID for writes; reads also accept a human ticket reference."),
  query: z.string().trim().min(1).max(300).optional(),
  limit: z.number().int().min(1).max(50).default(20),
  fields: z.record(z.string(), jsonValueSchema).default({})
    .describe("iTop attributes by name. A linked record such as the caller takes its numeric ID, or the attributes that find exactly one record, for example {\"first_name\":\"Budi\",\"name\":\"Santoso\"}. A link list such as contacts_list takes an array, for example [{\"contact_id\":14044,\"role_code\":\"manual\"}]."),
  message: z.string().trim().min(1).max(32_000).optional(),
  customerReportId: z.uuid().optional().describe("Create only: the id from a [customer-report] message header. The report goes to the ticket's private log, never to the description or public log."),
}).strict();
export type TicketOperationInput = z.infer<typeof ticketOperationToolSchema>;

function clarification(message: string, fields: string[] = []): ToolResult {
  return { error: JSON.stringify({ code: "CLARIFICATION_REQUIRED", message, fields }) };
}
function stateUnavailable(cause: string): ToolResult {
  return { error: JSON.stringify({ code: "TICKET_STATE_UNAVAILABLE", cause, message: "Could not read the ticket's current state, so no proposal was created. Check the connection and ticket ID, then retry." }) };
}
type TicketMutation = { actionId: string; input: JsonObject; allowedStates?: string[] };
function oqlString(value: string): string {
  return `'${value.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}
function readRequest(input: TicketOperationInput, mapping: ItopTicketMapping) {
  const common = { class: mapping.className, outputFields: "*" };
  if (input.operation === "read" && /^\d+$/.test(input.ticketId ?? "")) {
    return { actionId: "get_object", input: { ...common, id: Number(input.ticketId) } };
  }
  const titleQuery = oqlString("%" + (input.query ?? "") + "%");
  let predicate = `(${mapping.titleField} LIKE ${titleQuery} OR ${mapping.referenceField} = ${oqlString(input.query ?? "")})`;
  if (input.operation === "read") {
    predicate = `${mapping.referenceField} = ${oqlString(input.ticketId ?? "")}`;
  }
  return { actionId: "list_objects", input: { ...common, query: `SELECT ${mapping.className} WHERE ${predicate}`, limit: input.operation === "read" ? 2 : input.limit, page: 1 } };
}

/**
 * A new ticket. With a customer report, the original report and its source stay internal (private log only), and the
 * channel sets the ticket origin when the connection maps one, so iTop does not record its default.
 */
function createRequest(common: { class: string; fields: JsonObject; outputFields: string; comment: string }, mapping: ItopTicketMapping, report?: CustomerReport): TicketMutation {
  if (report === undefined) return { actionId: "create_object", input: common };
  const origin = customerReportOrigin(mapping, report.channel);
  return { actionId: "create_object", input: { ...common, fields: {
    ...common.fields,
    ...(origin === undefined ? {} : { [origin.field]: origin.value }),
    [mapping.internalLogField]: { add_item: { message: customerReportProvenance(report), format: "text" } },
  } } };
}

function mutationRequest(input: TicketOperationInput, mapping: ItopTicketMapping, report?: CustomerReport): TicketMutation | ToolResult {
  if (input.operation === "search" || input.operation === "read") return clarification("Use a read operation.");
  // Defaults describe a new ticket; a log entry or lifecycle change must not overwrite fields of an existing one.
  const supplied = input.operation === "create" ? { ...mapping.defaults, ...input.fields } : { ...input.fields };
  const unknown = Object.keys(supplied).filter((key) => !Object.hasOwn(mapping.fields, key) && !itopAttributeName.test(key));
  if (unknown.length > 0) return clarification("These are not iTop attribute names. Use the attribute names iTop shows for the class.", unknown);
  const attribute = (key: string) => Object.hasOwn(mapping.fields, key) ? mapping.fields[key] : key;
  const fields = Object.fromEntries(Object.entries(supplied).map(([key, value]) => [attribute(key), value]));
  const missing = mapping.requiredFields[input.operation].filter((key) => fields[attribute(key)] === undefined || fields[attribute(key)] === null || fields[attribute(key)] === "");
  if (missing.length > 0) return clarification("Ask the engineer for the configured required ticket fields.", missing);
  const statusFields = [...new Set(["status", mapping.statusField])].filter((field) => field in fields);
  if (statusFields.length > 0) return clarification("Change the ticket status with a lifecycle operation such as assign, resolve or close, not by setting a status field.", statusFields);
  const common = { class: mapping.className, fields, outputFields: "*", comment: "BitSentry chat: engineer-reviewed ticket operation" };
  if (input.operation === "create") return createRequest(common, mapping, report);
  const id = Number(input.ticketId);
  if (!/^\d+$/.test(input.ticketId ?? "") || !Number.isSafeInteger(id) || id < 1) return clarification("Read the ticket first and use its unambiguous numeric external ID.", ["ticketId"]);
  if (input.operation === "internal_log" || input.operation === "public_log") {
    if (!input.message) return clarification("Ask the engineer for the log entry content.", ["message"]);
    const field = input.operation === "public_log" ? mapping.publicLogField : mapping.internalLogField;
    return { actionId: "update_object", input: { ...common, id, fields: { ...fields, [field]: { add_item: { message: input.message, format: "text" } } } } };
  }
  const transition = mapping.stimuli[input.operation];
  if (transition === undefined) return clarification("This lifecycle operation has no configured mapping. Ask the engineer to configure its iTop stimulus.", [input.operation]);
  // Without listed source states, iTop itself refuses a transition the ticket's current state does not allow.
  return { actionId: "apply_stimulus", input: { ...common, id, stimulus: transition.stimulus }, ...(transition.from === undefined ? {} : { allowedStates: transition.from }) };
}

/** Reads the mapped status field of one ticket through the selected connection's read path. */
async function readTicketState(context: HostToolContext, connectionId: string, mapping: ItopTicketMapping, id: unknown, plugins: Parameters<typeof runIntegrationTool>[1]): Promise<{ state: string } | ToolResult> {
  const read = await runIntegrationTool(context.integrationConnections, plugins, {
    connectionId, actionId: "get_object", input: { class: mapping.className, id: jsonValueSchema.parse(id), outputFields: mapping.statusField },
  }, "read", { capture: false });
  if (read.output === undefined) {
    const code = (JSON.parse(read.error ?? "{}") as { code?: unknown }).code;
    return stateUnavailable(typeof code === "string" ? code : "READ_FAILED");
  }
  try {
    const { content, truncated } = JSON.parse(read.output) as { content: string; truncated: boolean };
    if (truncated) return stateUnavailable("RESPONSE_TRUNCATED");
    const state = readItopTicketState(JSON.parse(content), mapping.statusField);
    return state === undefined ? stateUnavailable("STATUS_FIELD_MISSING") : { state };
  } catch {
    return stateUnavailable("UNREADABLE_RESPONSE");
  }
}

function readOperation(
  context: HostToolContext, input: TicketOperationInput, mapping: ItopTicketMapping, plugins: Parameters<typeof runIntegrationTool>[1],
): Promise<ToolResult> | ToolResult {
  if (input.operation === "read" && /^\d+$/.test(input.ticketId ?? "") && (!Number.isSafeInteger(Number(input.ticketId)) || Number(input.ticketId) < 1)) return clarification("Use a positive numeric ticket ID or a human reference.", ["ticketId"]);
  if (input.operation === "read" && !input.ticketId) return clarification("Which ticket should be read?", ["ticketId"]);
  if (input.operation === "search" && !input.query) return clarification("What ticket title or reference should be searched?", ["query"]);
  return runIntegrationTool(context.integrationConnections, plugins, { connectionId: input.connectionId, ...readRequest(input, mapping) }, "read");
}

type ObservedTicketState = { field: string; value: string; allowedStates: string[] };

/** A lifecycle proposal is only allowed from a source state the connection's mapping permits. */
async function checkTicketState(
  context: HostToolContext, input: TicketOperationInput, mapping: ItopTicketMapping, id: unknown, allowedStates: string[],
  plugins: Parameters<typeof runIntegrationTool>[1],
): Promise<ObservedTicketState | ToolResult> {
  const observed = await readTicketState(context, input.connectionId, mapping, id, plugins);
  if (!("state" in observed)) return observed;
  if (!allowedStates.includes(observed.state)) {
    return { error: JSON.stringify({
      code: "INVALID_TICKET_STATE", operation: input.operation, currentState: observed.state, allowedStates,
      message: `The ticket is in state "${observed.state}"; ${input.operation} is only allowed from: ${allowedStates.join(", ")}. No proposal was created.`,
    }) };
  }
  return { field: mapping.statusField, value: observed.state, allowedStates };
}

/** iTop applies a write on the parent Ticket class by the object's real class, whose rules are not known beforehand. */
function parentClassRefusal(): ToolResult {
  return clarification("Name the ticket's own class, such as UserRequest or Incident, not Ticket.", ["class"]);
}

/**
 * A human reference ("R-000013") in a write resolves only against tickets this conversation already linked on the same
 * connection, and only when exactly one matches. Anything else is left for the clarification the write already gives.
 */
async function resolveStoredReference(context: HostToolContext, input: TicketOperationInput, configured: ItopTicketMapping | undefined): Promise<TicketOperationInput | ToolResult> {
  const reference = input.ticketId?.trim();
  if (input.class !== undefined && isItopParentTicketClass(input.class)) return parentClassRefusal();
  if (input.operation === "create" || input.operation === "search" || input.operation === "read" || reference === undefined || reference === "" || /^\d+$/.test(reference)) return input;
  const rows = (await context.integrationConnections?.listResources?.()) ?? [];
  // A linked ticket keeps the class it was read with; a card saved without one was read as the mapped class. Without a
  // class in the request, the linked ticket's class is used.
  const className = (row: IntegrationResource) => typeof row.state.className === "string" ? row.state.className : configured?.className;
  const referenceOf = (row: IntegrationResource) => row.state[itopTicketMappingFor(configured, className(row)).referenceField];
  const sameRequestedClass = (row: IntegrationResource) => {
    const rowClass = className(row);
    return input.class === undefined || (rowClass !== undefined && sameItopClass(rowClass, input.class));
  };
  const matches = rows.filter((row) => row.connectionId === input.connectionId && row.resourceType === "ticket" && String(referenceOf(row)) === reference && sameRequestedClass(row));
  if (matches.length > 1) return clarification(`More than one linked ticket has the reference ${reference}. Ask the engineer which one, then use its numeric external ID.`, ["ticketId"]);
  const match = matches[0];
  if (match === undefined) return input;
  const linkedClass = input.class === undefined ? className(match) : undefined;
  if (linkedClass !== undefined && isItopParentTicketClass(linkedClass)) return parentClassRefusal();
  return { ...input, ticketId: match.externalId, ...(linkedClass === undefined ? {} : { class: linkedClass }) };
}

/** The report named by a create, read from this conversation only. */
async function customerReportFor(context: HostToolContext, input: TicketOperationInput): Promise<CustomerReport | ToolResult | undefined> {
  if (input.customerReportId === undefined) return undefined;
  if (input.operation !== "create") return clarification("A customer report can only be attached when creating a ticket.", ["customerReportId"]);
  const report = await context.integrationConnections?.getCustomerReport?.(input.customerReportId);
  if (report === null || report === undefined) return { error: JSON.stringify({ code: "CUSTOMER_REPORT_NOT_FOUND", message: "This customer report was not found in this conversation. Ask the engineer to share it again in chat. No write was proposed." }) };
  const corrected = customerReportCorrected(report);
  return corrected === null ? report : { error: JSON.stringify({ code: corrected.code, message: corrected.message }) };
}

export async function ticketOperation(context: HostToolContext, input: TicketOperationInput): Promise<ToolResult> {
  const connection = (await context.integrationConnections?.list())?.find((row) => row.id === input.connectionId);
  if (connection?.pluginId !== "itop") return clarification("Choose an iTop connection.");
  const readMapping = itopTicketMappingFor(connection.ticketMapping, input.class);
  const plugins = await context.pluginRuntime?.listPlugins() ?? [];
  if (input.operation === "read" || input.operation === "search") {
    return readOperation(context, input, readMapping, plugins);
  }
  const resolved = await resolveStoredReference(context, input, connection.ticketMapping);
  if (!("connectionId" in resolved)) return resolved;
  const mapping = itopTicketMappingFor(connection.ticketMapping, resolved.class);
  const report = await customerReportFor(context, input);
  if (report !== undefined && !("channel" in report)) return report;
  const request = mutationRequest(resolved, mapping, report);
  if (!("actionId" in request)) return request;
  const placeholderRefusal = refuseUnfilledPublicLogPlaceholders(request.input.fields, itopPublicLogFields(mapping));
  if (placeholderRefusal !== undefined) return placeholderRefusal;
  const { allowedStates, ...unresolvedAction } = request;
  const suppliedFields = unresolvedAction.input.fields;
  let action = unresolvedAction;
  if (isJsonObject(suppliedFields)) {
    const lookups = await resolveTicketLookups(context, plugins, input.connectionId, suppliedFields);
    if ("refusal" in lookups) return lookups.refusal;
    action = { ...unresolvedAction, input: { ...unresolvedAction.input, fields: lookups.fields } };
  }
  let observedTicketState: ObservedTicketState | undefined;
  if (allowedStates !== undefined) {
    const observed = await checkTicketState(context, input, mapping, action.input.id, allowedStates, plugins);
    if (!("value" in observed)) return observed;
    observedTicketState = observed;
  }
  const result = await runIntegrationTool(context.integrationConnections, plugins, { connectionId: input.connectionId, ...action }, "preview", {
    ticketOperation: ticketWriteOperationSchema.parse(input.operation), ...(report === undefined ? {} : { customerReportId: report.id }),
  });
  if (result.output !== undefined) result.output = previewWithFlags(result.output, input, mapping, action, observedTicketState);
  return result;
}

/** The preview as saved, plus whether it is public and whether it needs an explicit close request. */
function previewWithFlags(output: string, input: TicketOperationInput, mapping: ItopTicketMapping, action: Omit<TicketMutation, "allowedStates">, observedTicketState: ObservedTicketState | undefined) {
  const preview = JSON.parse(output) as JsonObject;
  const fields = jsonObjectSchema.parse(action.input.fields ?? {});
  return JSON.stringify({
    ...preview, ticketOperation: input.operation,
    publicUpdate: preview.publicUpdate === true || input.operation === "public_log" || itopPublicLogFields(mapping).some((field) => field in fields),
    requiresExplicitCloseRequest: preview.requiresCloseRequest === true || input.operation === "close",
    ...(observedTicketState === undefined ? {} : { observedTicketState }),
  });
}
