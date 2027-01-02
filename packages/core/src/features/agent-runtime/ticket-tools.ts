import { isJsonObject, jsonObjectSchema, jsonValueSchema } from "../../shared/json";
import type { JsonObject } from "../../shared/json";
import { z } from "zod";
import type { HostToolContext } from "./host-tools";
import { runConnectorTool } from "./connector-tools";
import { customerReportOrigin, isItopParentTicketClass, itopPublicLogFields, itopTicketMappingFor, sameItopClass, ticketWriteOperationSchema, type ItopTicketMapping, type TicketWriteOperation } from "../connectors/itop-ticket-mapping";
import { readItopTicketFields, readItopTicketState } from "../connectors/read-itop-ticket-state";
import { attributeName, oqlString, resolveTicketLookups } from "./resolve-ticket-lookups";
import { refuseUnfilledPublicLogPlaceholders } from "./refuse-unfilled-public-log-placeholders";
import { customerReportCorrected, customerReportProvenance, type CustomerReport } from "../connectors/customer-reports";
import type { ToolResult } from "./types";
import type { ConnectorResource } from "../connectors/connector-resources";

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

function numericTicketId({ ticketId = "" }: TicketOperationInput): number | undefined {
  const id = Number(ticketId);
  return /^\d+$/.test(ticketId) && Number.isSafeInteger(id) && id >= 1 ? id : undefined;
}
function attributeOf(mapping: ItopTicketMapping, key: string): string {
  return Object.hasOwn(mapping.fields, key) ? mapping.fields[key] ?? key : key;
}
function byAttribute(mapping: ItopTicketMapping, fields: JsonObject): JsonObject {
  return Object.fromEntries(Object.entries(fields).map(([key, value]) => [attributeOf(mapping, key), value]));
}
/** The fields the connection requires for an operation that the write leaves empty, by their configured names. */
function missingRequiredFields(mapping: ItopTicketMapping, operation: TicketWriteOperation, fields: JsonObject): string[] {
  return mapping.requiredFields[operation].filter((key) => [undefined, null, ""].includes(fields[attributeOf(mapping, key)] as string | null | undefined));
}

function mutationRequest(input: TicketOperationInput, mapping: ItopTicketMapping, report?: CustomerReport): TicketMutation | ToolResult {
  if (input.operation === "search" || input.operation === "read") return clarification("Use a read operation.");
  // Defaults describe a new ticket; a log entry or lifecycle change must not overwrite fields of an existing one.
  const supplied = input.operation === "create" ? { ...mapping.defaults, ...input.fields } : { ...input.fields };
  const unknown = Object.keys(supplied).filter((key) => !Object.hasOwn(mapping.fields, key) && !attributeName.test(key));
  if (unknown.length > 0) return clarification("These are not iTop attribute names. Use the attribute names iTop shows for the class.", unknown);
  const fields = byAttribute(mapping, supplied);
  const missing = missingRequiredFields(mapping, input.operation, fields);
  if (missing.length > 0) return clarification("Ask the engineer for the configured required ticket fields.", missing);
  const statusFields = [...new Set(["status", mapping.statusField])].filter((field) => field in fields);
  if (statusFields.length > 0) return clarification("Change the ticket status with a lifecycle operation such as assign, resolve or close, not by setting a status field.", statusFields);
  const common = { class: mapping.className, fields, outputFields: "*", comment: "BitSentry chat: engineer-reviewed ticket operation" };
  if (input.operation === "create") return createRequest(common, mapping, report);
  const id = Number(input.ticketId);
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

/** Reads some attributes of one ticket through the selected connection's read path. */
async function readTicketAttributes(context: HostToolContext, connectionId: string, mapping: ItopTicketMapping, id: unknown, attributes: string[], connectors: Parameters<typeof runConnectorTool>[1]): Promise<{ payload: unknown } | ToolResult> {
  const read = await runConnectorTool(context.connectorConnections, connectors, {
    connectionId, actionId: "get_object", input: { class: mapping.className, id: jsonValueSchema.parse(id), outputFields: attributes.join(",") },
  }, "read", { capture: false });
  if (read.output === undefined) {
    const code = (JSON.parse(read.error ?? "{}") as { code?: unknown }).code;
    return stateUnavailable(typeof code === "string" ? code : "READ_FAILED");
  }
  try {
    const { content, truncated } = JSON.parse(read.output) as { content: string; truncated: boolean };
    if (truncated) return stateUnavailable("RESPONSE_TRUNCATED");
    return { payload: JSON.parse(content) as unknown };
  } catch {
    return stateUnavailable("UNREADABLE_RESPONSE");
  }
}

/** iTop returns "0" for a link that is not set, such as a ticket without a service. */
const ITOP_EMPTY_VALUES: readonly string[] = ["", "0"];

/**
 * An assignment keeps the required fields the ticket already has, such as its request type, so the engineer is not asked
 * for them. The team and the agent are never filled in: they are what the assignment decides, so they must be named.
 */
async function keepRequiredAssignFields(context: HostToolContext, input: TicketOperationInput, mapping: ItopTicketMapping, connectors: Parameters<typeof runConnectorTool>[1]): Promise<TicketOperationInput> {
  const id = numericTicketId(input);
  if (input.operation !== "assign" || id === undefined) return input;
  const decided = ["team", "agent", "team_id", "agent_id"].map((key) => attributeOf(mapping, key));
  const attributes = missingRequiredFields(mapping, "assign", byAttribute(mapping, input.fields))
    .map((key) => attributeOf(mapping, key)).filter((attribute) => !decided.includes(attribute));
  if (attributes.length === 0) return input;
  const read = await readTicketAttributes(context, input.connectionId, mapping, id, attributes, connectors);
  const ticket = "payload" in read ? readItopTicketFields(read.payload) ?? {} : {};
  const kept = attributes.flatMap((attribute) => {
    const value = ticket[attribute];
    const usable = (typeof value === "string" || typeof value === "number") && !ITOP_EMPTY_VALUES.includes(String(value).trim());
    return usable ? [[attribute, value]] : [];
  });
  return { ...input, fields: { ...input.fields, ...Object.fromEntries(kept) as JsonObject } };
}

function readOperation(
  context: HostToolContext, input: TicketOperationInput, mapping: ItopTicketMapping, connectors: Parameters<typeof runConnectorTool>[1],
): Promise<ToolResult> | ToolResult {
  if (input.operation === "read" && /^\d+$/.test(input.ticketId ?? "") && (!Number.isSafeInteger(Number(input.ticketId)) || Number(input.ticketId) < 1)) return clarification("Use a positive numeric ticket ID or a human reference.", ["ticketId"]);
  if (input.operation === "read" && !input.ticketId) return clarification("Which ticket should be read?", ["ticketId"]);
  if (input.operation === "search" && !input.query) return clarification("What ticket title or reference should be searched?", ["query"]);
  return runConnectorTool(context.connectorConnections, connectors, { connectionId: input.connectionId, ...readRequest(input, mapping) }, "read");
}

type ObservedTicketState = { field: string; value: string; allowedStates: string[] };

/** A lifecycle proposal is only allowed from a source state the connection's mapping permits. */
async function checkTicketState(
  context: HostToolContext, input: TicketOperationInput, mapping: ItopTicketMapping, id: unknown, allowedStates: string[],
  connectors: Parameters<typeof runConnectorTool>[1],
): Promise<ObservedTicketState | ToolResult> {
  const read = await readTicketAttributes(context, input.connectionId, mapping, id, [mapping.statusField], connectors);
  if (!("payload" in read)) return read;
  const state = readItopTicketState(read.payload, mapping.statusField);
  if (state === undefined) return stateUnavailable("STATUS_FIELD_MISSING");
  if (!allowedStates.includes(state)) {
    return { error: JSON.stringify({
      code: "INVALID_TICKET_STATE", operation: input.operation, currentState: state, allowedStates,
      message: `The ticket is in state "${state}"; ${input.operation} is only allowed from: ${allowedStates.join(", ")}. No proposal was created.`,
    }) };
  }
  return { field: mapping.statusField, value: state, allowedStates };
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
  const rows = (await context.connectorConnections?.listResources?.()) ?? [];
  // A linked ticket keeps the class it was read with; a card saved without one was read as the mapped class. Without a
  // class in the request, the linked ticket's class is used.
  const className = (row: ConnectorResource) => typeof row.state.className === "string" ? row.state.className : configured?.className;
  const referenceOf = (row: ConnectorResource) => row.state[itopTicketMappingFor(configured, className(row)).referenceField];
  const sameRequestedClass = (row: ConnectorResource) => {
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

/**
 * The write with its ticket's numeric ID. This is checked before the required fields: the ticket may already have them,
 * and then the engineer should not be asked for them.
 */
async function resolveWriteTarget(context: HostToolContext, input: TicketOperationInput, configured: ItopTicketMapping | undefined): Promise<TicketOperationInput | ToolResult> {
  const resolved = await resolveStoredReference(context, input, configured);
  if (!("connectionId" in resolved) || resolved.operation === "create" || numericTicketId(resolved) !== undefined) return resolved;
  return clarification("Read the ticket first and use its unambiguous numeric external ID.", ["ticketId"]);
}

/** The report named by a create, read from this conversation only. */
async function customerReportFor(context: HostToolContext, input: TicketOperationInput): Promise<CustomerReport | ToolResult | undefined> {
  if (input.customerReportId === undefined) return undefined;
  if (input.operation !== "create") return clarification("A customer report can only be attached when creating a ticket.", ["customerReportId"]);
  const report = await context.connectorConnections?.getCustomerReport?.(input.customerReportId);
  if (report === null || report === undefined) return { error: JSON.stringify({ code: "CUSTOMER_REPORT_NOT_FOUND", message: "This customer report was not found in this conversation. Ask the engineer to share it again in chat. No write was proposed." }) };
  const corrected = customerReportCorrected(report);
  return corrected === null ? report : { error: JSON.stringify({ code: corrected.code, message: corrected.message }) };
}

export async function ticketOperation(context: HostToolContext, input: TicketOperationInput): Promise<ToolResult> {
  const connection = (await context.connectorConnections?.list())?.find((row) => row.id === input.connectionId);
  if (connection?.connectorId !== "itop") return clarification("Choose an iTop connection.");
  const readMapping = itopTicketMappingFor(connection.ticketMapping, input.class);
  const connectors = await context.connectorRuntime?.listConnectors() ?? [];
  if (input.operation === "read" || input.operation === "search") {
    return readOperation(context, input, readMapping, connectors);
  }
  const resolved = await resolveWriteTarget(context, input, connection.ticketMapping);
  if (!("connectionId" in resolved)) return resolved;
  const mapping = itopTicketMappingFor(connection.ticketMapping, resolved.class);
  const report = await customerReportFor(context, input);
  if (report !== undefined && !("channel" in report)) return report;
  const request = mutationRequest(await keepRequiredAssignFields(context, resolved, mapping, connectors), mapping, report);
  if (!("actionId" in request)) return request;
  const placeholderRefusal = refuseUnfilledPublicLogPlaceholders(request.input.fields, itopPublicLogFields(mapping));
  if (placeholderRefusal !== undefined) return placeholderRefusal;
  const { allowedStates, ...unresolvedAction } = request;
  const suppliedFields = unresolvedAction.input.fields;
  let action = unresolvedAction;
  if (isJsonObject(suppliedFields)) {
    const lookups = await resolveTicketLookups(context, connectors, input.connectionId, suppliedFields);
    if ("refusal" in lookups) return lookups.refusal;
    action = { ...unresolvedAction, input: { ...unresolvedAction.input, fields: lookups.fields } };
  }
  let observedTicketState: ObservedTicketState | undefined;
  if (allowedStates !== undefined) {
    const observed = await checkTicketState(context, input, mapping, action.input.id, allowedStates, connectors);
    if (!("value" in observed)) return observed;
    observedTicketState = observed;
  }
  const result = await runConnectorTool(context.connectorConnections, connectors, { connectionId: input.connectionId, ...action }, "preview", {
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
