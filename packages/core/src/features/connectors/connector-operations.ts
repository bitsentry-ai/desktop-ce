import { jsonInputObjectSchema, jsonObjectSchema } from "../../shared/json";
import type { JsonInputObject, JsonObject } from "../../shared/json";
import { buildConnectorInputSchema } from "@bitsentry/connector-sdk";
import { z } from "zod";
import { readNamesResource } from "./connector-resources";
import type { ItopTicketMapping } from "./itop-ticket-mapping";
import type { ConnectorConnection } from "./connector-connections";
import { customerReportOrigin, isItopParentTicketClass, itopPublicLogFields, itopTicketMappingFor, ticketWriteOperationSchema } from "./itop-ticket-mapping";
import { readItopTicketState } from "./read-itop-ticket-state";
import type { DesktopConnectorDescriptor, DesktopConnectorExecutionResult } from "./connectors.types";
import {
  CustomerReportLinkError, customerReportCorrected, customerReportLinkDecision, customerReportProvenance, customerReportRefusal, customerReportSummarySchema,
  NOT_APPLIED_MESSAGE, REFUSED_BEFORE_WRITE, summarizeCustomerReport, type CustomerReport, type CustomerReportStore,
} from "./customer-reports";

export const connectorOperationSchema = z.object({
  id: z.uuid(), threadId: z.string().min(1), connectionId: z.uuid(),
  connectionName: z.string(), target: z.string(), connectorId: z.string(), actionId: z.string(),
  input: jsonObjectSchema, publicUpdate: z.boolean(), requiresCloseRequest: z.boolean(),
  // Kept from the preview so approval can refuse when the connector or the connection changed since.
  connectorVersion: z.string(), connectionRevision: z.string().optional(), ticketOperation: ticketWriteOperationSchema.optional(),
  // The customer report this ticket create carries in its private log.
  customerReport: customerReportSummarySchema.optional(),
  status: z.enum(["proposed", "executing", "succeeded", "failed", "uncertain", "cancelled", "reconciled"]),
  createdAt: z.string(), updatedAt: z.string(), result: z.unknown().optional(), message: z.string().optional(),
});
export type ConnectorOperation = z.infer<typeof connectorOperationSchema>;
export type ConnectorWriteRequest = { connectionId: string; actionId: string; input: JsonInputObject };
export type ConnectorWriteMeta = { ticketOperation?: z.infer<typeof ticketWriteOperationSchema>; customerReportId?: string };
type OperationPatch = Pick<ConnectorOperation, "status" | "updatedAt"> & Partial<Pick<ConnectorOperation, "result" | "message">>;
export interface ConnectorOperationStore {
  list(threadId: string): Promise<ConnectorOperation[]>;
  get(id: string): Promise<ConnectorOperation | null>;
  /** `intentKey` names the proposal for duplicate prevention when a store keeps it apart from the operation ID. */
  create(operation: ConnectorOperation, intentKey?: string): Promise<void>;
  findByIntent?(connectionId: string, intentKey: string): Promise<ConnectorOperation | null>;
  /** A store that fences execution by lease. It decides who runs a write and settles an expired one as uncertain. */
  lease?: {
    approveAndClaim(id: string): Promise<string | null>;
    heartbeat(id: string, token: string): Promise<boolean>;
    finish(id: string, token: string, patch: OperationPatch): Promise<boolean>;
    expire(): Promise<string[]>;
  };
  transition(id: string, expected: ConnectorOperation["status"], patch: Pick<ConnectorOperation, "status" | "updatedAt"> & Partial<Pick<ConnectorOperation, "result" | "message">>, expectedUpdatedAt?: string): Promise<boolean>;
}
export interface ConnectorWriteRuntime {
  connection: ConnectorConnection;
  connector: DesktopConnectorDescriptor;
  execute(request: ConnectorWriteRequest): Promise<DesktopConnectorExecutionResult>;
  /** Runs a read-only action on the same connection snapshot that `execute` would use. */
  read(request: ConnectorWriteRequest): Promise<DesktopConnectorExecutionResult>;
}

const activeExecutions = new Map<string, number>();

export function validateWrite(runtime: ConnectorWriteRuntime, request: ConnectorWriteRequest) {
  const action = runtime.connector.actions.find((row) => row.id === request.actionId);
  if (runtime.connection.availability !== "configured" || action?.riskLevel !== "write" || ["delete_object", "delete_document"].includes(request.actionId)) throw new Error("This write is unavailable.");
  if (Object.keys(request.input).some((key) => !action.fields.some((field) => field.key === key))) throw new Error("Unknown action field.");
  const input = jsonInputObjectSchema.parse(buildConnectorInputSchema(action.fields).parse(request.input));
  if (action.fields.some((field) => field.required && (input[field.key] === undefined || input[field.key] === null || input[field.key] === ""))) throw new Error("Required fields are missing.");
  // An update must name the revision the engineer saw, or it could overwrite a newer edit.
  if (runtime.connector.id === "outline" && action.id === "update_document" && !Number.isSafeInteger(input.lastRevision)) throw new Error("Read the current document revision before proposing an update.");
  return input;
}

function lifecycleTransition(mapping: ItopTicketMapping, ticketOperation: ConnectorWriteMeta["ticketOperation"]) {
  return Object.entries(mapping.stimuli).find(([name]) => name === ticketOperation)?.[1];
}

/**
 * The configured mapping for its own class, and stock iTop ticket rules for every other class on the connection. A write
 * without a class targets UserRequest, as the iTop connector defaults it.
 */
function itopMapping(connection: ConnectorConnection, input: JsonInputObject) {
  return itopTicketMappingFor(connection.ticketMapping, typeof input.class === "string" ? input.class : "UserRequest");
}

/**
 * The close stimulus closes the ticket, even when the mapping also uses it to resolve. Any stimulus the mapping does not
 * name as an assign, acknowledge or resolve step may close it too.
 */
function mayClose(mapping: ItopTicketMapping, stimulus: unknown) {
  if (stimulus === mapping.stimuli.close?.stimulus) return true;
  return ![mapping.stimuli.assign, mapping.stimuli.acknowledge, mapping.stimuli.resolve].some((transition) => transition?.stimulus === stimulus);
}

export function classify(runtime: ConnectorWriteRuntime, request: ConnectorWriteRequest, ticketOperation: ConnectorWriteMeta["ticketOperation"]) {
  const mapping = runtime.connector.id === "itop" ? itopMapping(runtime.connection, request.input) : undefined;
  const fields = mapping === undefined ? {} : jsonObjectSchema.parse(request.input.fields ?? {});
  if (mapping !== undefined) {
    if (typeof request.input.class === "string" && isItopParentTicketClass(request.input.class)) throw new Error("Name the ticket's own class, such as UserRequest or Incident, not Ticket.");
    // Direct state changes bypass lifecycle stimuli and are never approved. The state attribute is
    // configurable per connection, so both it and the common `status` name are refused.
    if (["status", mapping.statusField].some((attribute) => attribute in fields)) throw new Error("Use a configured lifecycle operation to change ticket status.");
    // A ticket operation, and any stimulus on the configured class, must carry the stimulus its operation maps.
    // iTop itself refuses a stimulus that the object's current state does not allow.
    const configured = mapping === runtime.connection.ticketMapping;
    if (request.actionId === "apply_stimulus" && (configured || ticketOperation !== undefined) && lifecycleTransition(mapping, ticketOperation)?.stimulus !== request.input.stimulus) throw new Error("This lifecycle transition is not configured.");
    // Whatever remains must be mapped, and the configured required fields must be present, even if the preview was made earlier.
    validateTicketFields(mapping, request, fields);
  }
  return {
    publicUpdate: runtime.connector.id === "outline" || (mapping !== undefined && itopPublicLogFields(mapping).some((field) => field in fields)),
    requiresCloseRequest: mapping !== undefined && request.actionId === "apply_stimulus" && (ticketOperation === "close" || mayClose(mapping, request.input.stimulus)),
  };
}

/** The connection and connector at approval must be the ones the engineer saw in the preview. */
function assertUnchanged(runtime: ConnectorWriteRuntime, operation: ConnectorOperation) {
  const { connection, connector } = runtime;
  if (connection.target !== operation.target || connector.id !== operation.connectorId || connection.revision !== operation.connectionRevision) throw new Error("Connection changed. Create a new preview.");
  if (connector.version !== operation.connectorVersion) throw new Error("Connector changed. Create a new preview.");
}

/** A lifecycle change is checked against the ticket's state now, not the state seen at preview time. */
export async function assertTicketState(runtime: ConnectorWriteRuntime, operation: ConnectorOperation) {
  if (runtime.connector.id !== "itop" || operation.actionId !== "apply_stimulus") return;
  const mapping = itopMapping(runtime.connection, operation.input);
  const configured = mapping === runtime.connection.ticketMapping;
  if (!configured && operation.ticketOperation === undefined) return;
  const transition = lifecycleTransition(mapping, operation.ticketOperation);
  if (transition === undefined || transition.stimulus !== operation.input.stimulus) throw new Error("Ticket mapping changed. Create a new preview.");
  if (transition.from === undefined) return;
  let state: string | undefined;
  try {
    const read = await runtime.read({ connectionId: operation.connectionId, actionId: "get_object", input: { class: mapping.className, id: operation.input.id, outputFields: mapping.statusField } });
    state = read.ok ? readItopTicketState(read.data, mapping.statusField) : undefined;
  } catch {
    state = undefined;
  }
  if (state === undefined) throw new Error("Could not read the ticket state. Nothing was changed; retry.");
  if (!transition.from.includes(state)) throw new Error(`The ticket is in state "${state}"; ${String(operation.ticketOperation)} is only allowed from: ${transition.from.join(", ")}. Nothing was changed.`);
}

/**
 * A report may only go to the private log of a new ticket, exactly as the report store holds it, and never to a
 * customer-visible field. Both products check this before a proposal is saved.
 */
export function assertCustomerReportWrite(runtime: Pick<ConnectorWriteRuntime, "connection" | "connector">, request: ConnectorWriteRequest, meta: ConnectorWriteMeta, report: CustomerReport) {
  if (runtime.connector.id !== "itop" || request.actionId !== "create_object" || meta.ticketOperation !== "create") {
    throw new Error("A customer report can only be attached to a new iTop ticket.");
  }
  const mapping = itopMapping(runtime.connection, request.input);
  const fields = jsonObjectSchema.parse(request.input.fields ?? {});
  if (itopPublicLogFields(mapping).some((field) => field in fields)) throw new Error("A customer report ticket cannot write the public log.");
  const entry = z.object({ add_item: z.object({ message: z.string(), format: z.literal("text") }).strict() }).strict().safeParse(fields[mapping.internalLogField]);
  if (!entry.success || entry.data.add_item.message !== customerReportProvenance(report)) throw new Error("The customer report must be recorded unchanged in the private log.");
  // The ticket origin, when the connection maps one, must say how the report arrived.
  const origin = customerReportOrigin(mapping, report.channel);
  if (origin !== undefined && fields[origin.field] !== origin.value) throw new Error(`The ticket origin must be "${origin.value}" for a ${report.channel} report.`);
}

/** Approval is an application action; no agent tool receives this capability. */
export class ConnectorOperationService {
  constructor(
    private readonly store: ConnectorOperationStore,
    private readonly resolve: (id: string) => Promise<ConnectorWriteRuntime>,
    private readonly reports?: CustomerReportStore,
  ) {}
  async list(threadId: string) {
    if (this.store.lease) await this.store.lease.expire();
    else {
      for (const row of await this.store.list(threadId)) {
        if (row.status === "executing" && Date.now() - Date.parse(row.updatedAt) > 120_000) {
          await this.store.transition(row.id, "executing", { status: "uncertain", updatedAt: new Date().toISOString(), message: "Execution has not confirmed completion. Inspect the remote system before recovery." }, row.updatedAt);
        }
      }
    }
    const current = await this.store.list(threadId);
    return current.map((row) => {
      if (row.status === "uncertain" && (activeExecutions.get(row.id) ?? 0) > 0) {
        return {
          ...row,
          message: "The original write is still running. Wait for it to finish before reconciling.",
        };
      }
      return row;
    });
  }

  async propose(threadId: string, request: ConnectorWriteRequest, meta: ConnectorWriteMeta = {}, renewalOf?: string): Promise<ConnectorOperation> {
    const runtime = await this.resolve(request.connectionId);
    const input = validateWrite(runtime, request);
    const now = new Date().toISOString();
    const report = await this.customerReportFor(threadId, runtime, { ...request, input }, meta);
    if (renewalOf === undefined) {
      const { previous, closed } = await this.previousProposal(threadId, runtime, { ...request, input }, meta, report);
      if (previous !== undefined && !proposalChangedNothing(previous.status)) return previous;
      // Keyed by how many of these proposals closed, so concurrent retries agree on one new proposal.
      if (previous !== undefined) return this.propose(threadId, request, meta, `retry:${String(closed)}`);
    }
    const linked = report === undefined ? undefined : await this.linkedCreate(report);
    if (linked !== undefined) return linked;
    const intentKey = await proposalId({ threadId, connectionId: request.connectionId, connectorId: runtime.connector.id, connectorVersion: runtime.connector.version, connectionRevision: runtime.connection.revision ?? null, target: runtime.connection.target, actionId: request.actionId, input, ticketOperation: meta.ticketOperation ?? null, renewalOf: renewalOf ?? null, customerReportId: report?.id ?? null, after: report?.operationId ?? null });
    const find = () => this.store.findByIntent ? this.store.findByIntent(request.connectionId, intentKey) : this.store.get(intentKey);
    const existing = await find();
    if (existing !== null) return existing;
    // A store that keeps the intent apart gives every operation its own random ID, so two runtimes cannot collide on one.
    const id = this.store.findByIntent ? crypto.randomUUID() : intentKey;
    const operation = connectorOperationSchema.parse({
      id, threadId, connectionId: runtime.connection.id,
      connectionName: runtime.connection.name, target: runtime.connection.target,
      connectorId: runtime.connector.id, actionId: request.actionId, input,
      connectorVersion: runtime.connector.version, connectionRevision: runtime.connection.revision, ticketOperation: meta.ticketOperation,
      ...(report === undefined ? {} : { customerReport: summarizeCustomerReport(report) }),
      ...classify(runtime, { ...request, input }, meta.ticketOperation), status: "proposed", createdAt: now, updatedAt: now,
    });
    try {
      await this.store.create(operation, intentKey);
    } catch (error) {
      const concurrent = await find();
      if (concurrent !== null) return concurrent;
      throw error;
    }
    if (report !== undefined) await this.linkReport(threadId, report, operation.id);
    return operation;
  }

  /** The report a ticket create carries, checked to be in this conversation and only in the private log. */
  private async customerReportFor(threadId: string, runtime: ConnectorWriteRuntime, request: ConnectorWriteRequest, meta: ConnectorWriteMeta): Promise<CustomerReport | undefined> {
    if (meta.customerReportId === undefined) return undefined;
    const report = this.reports === undefined ? null : await this.reports.get(threadId, meta.customerReportId);
    if (report === null) throw new CustomerReportLinkError("CUSTOMER_REPORT_NOT_FOUND", "This customer report was not found in this conversation. Ask the engineer to share it again in chat.");
    const corrected = customerReportCorrected(report);
    if (corrected !== null) throw corrected;
    assertCustomerReportWrite(runtime, request, meta, report);
    return report;
  }

  /** An identical earlier request answers a repeated submission. For a report, only the operation it points to counts. */
  private async previousProposal(threadId: string, runtime: ConnectorWriteRuntime, request: ConnectorWriteRequest, meta: ConnectorWriteMeta, report: CustomerReport | undefined) {
    const same = (await this.store.list(threadId)).filter((row) => row.connectionId === request.connectionId && row.target === runtime.connection.target && row.connectorId === runtime.connector.id && row.actionId === request.actionId && row.ticketOperation === meta.ticketOperation && row.customerReport?.id === report?.id && JSON.stringify(canonical(row.input)) === JSON.stringify(canonical(request.input))).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const previous = same.find((row) => row.status !== "proposed" || (row.connectorVersion === runtime.connector.version && row.connectionRevision === runtime.connection.revision));
    return {
      previous: previous !== undefined && (report === undefined || previous.id === report.operationId) ? previous : undefined,
      closed: same.filter((row) => proposalChangedNothing(row.status)).length,
    };
  }

  /** The earlier create to return instead of a new one; throws while its outcome is open or unknown. */
  private async linkedCreate(report: CustomerReport): Promise<ConnectorOperation | undefined> {
    const linked = report.operationId === null ? null : await this.store.get(report.operationId);
    if (linked === null) return undefined;
    const decision = customerReportLinkDecision(linked);
    if (decision === "refuse") throw customerReportRefusal(linked);
    return decision === "reuse" ? linked : undefined;
  }

  /** The report moves to the new operation only if it still points where it did when the decision was made. */
  private async linkReport(threadId: string, report: CustomerReport, operationId: string) {
    if (this.reports === undefined || await this.reports.link(threadId, report.id, report.operationId, operationId)) return;
    await this.store.transition(operationId, "proposed", { status: "cancelled", updatedAt: new Date().toISOString() });
    throw new CustomerReportLinkError("CUSTOMER_REPORT_CHANGED", "Another ticket proposal for this customer report was saved at the same time. Review the existing proposal instead.");
  }

  async renew(threadId: string, id: string) {
    const previous = await this.owned(threadId, id);
    if (!["succeeded", "reconciled", "failed", "cancelled"].includes(previous.status)) throw new Error("Resolve the previous outcome before proposing a repeat.");
    return this.propose(threadId, { connectionId: previous.connectionId, actionId: previous.actionId, input: previous.input }, { ticketOperation: previous.ticketOperation, customerReportId: previous.customerReport?.id }, previous.id);
  }

  async reconcile(threadId: string, id: string, applied: boolean, confirmed: boolean, externalId?: string) {
    const operation = await this.owned(threadId, id);
    if (!confirmed || operation.status !== "uncertain") throw new Error("Inspect the remote system and explicitly confirm the outcome first.");
    if ((activeExecutions.get(id) ?? 0) > 0) throw new Error("The original write is still running. Wait for it to finish before reconciling.");
    let result: unknown;
    if (applied) {
      if (!externalId) throw new Error("Provide the external resource ID you inspected.");
      const runtime = await this.resolve(operation.connectionId);
      assertUnchanged(runtime, operation);
      const request = recoveryRead(operation, externalId, runtime.connector);
      if (runtime.connector.actions.find((action) => action.id === request.actionId)?.riskLevel !== "read") throw new Error("Resource verification is unavailable.");
      const response = await runtime.read(request);
      // The read must return exactly the resource the engineer named, not just any successful answer.
      const matches = response.ok && readNamesResource(operation.connectorId, response.data, externalId, operation.connectorId === "itop" ? operation.input.class : undefined);
      if (!matches) throw new Error("The remote system did not return the exact remote resource you named, so it could not be verified. Keep this outcome uncertain.");
      result = response.data;
    }
    await this.store.transition(id, "uncertain", { status: applied ? "reconciled" : "failed", result, message: applied ? "The engineer confirmed the change and the remote resource was read successfully." : NOT_APPLIED_MESSAGE, updatedAt: new Date().toISOString() });
    return this.owned(threadId, id);
  }

  private async owned(threadId: string, id: string): Promise<ConnectorOperation> {
    const operation = await this.store.get(id);
    if (operation === null || operation.threadId !== threadId) throw new Error("Proposal not found in this conversation.");
    return operation;
  }

  async cancel(threadId: string, id: string) {
    await this.owned(threadId, id);
    await this.store.transition(id, "proposed", { status: "cancelled", updatedAt: new Date().toISOString() });
    return this.owned(threadId, id);
  }

  async approve(threadId: string, id: string, closeRequested: boolean): Promise<ConnectorOperation> {
    const operation = await this.owned(threadId, id);
    if (operation.status !== "proposed") return operation;
    if (operation.requiresCloseRequest && !closeRequested) throw new Error("This change can close the ticket, so it needs an explicit engineer request.");
    const runtime = await this.resolve(operation.connectionId);
    assertUnchanged(runtime, operation);
    validateWrite(runtime, operation);
    const flags = classify(runtime, operation, operation.ticketOperation);
    if (flags.requiresCloseRequest !== operation.requiresCloseRequest || flags.publicUpdate !== operation.publicUpdate) throw new Error("Ticket mapping changed. Create a new preview.");
    await assertTicketState(runtime, operation);
    return this.withExecutionFence(id, async () => {
      const lease = this.store.lease;
      const token = lease ? await lease.approveAndClaim(id) : null;
      if (lease ? token === null : !await this.store.transition(id, "proposed", { status: "executing", updatedAt: new Date().toISOString() })) return this.owned(threadId, id);
      // The outcome is recorded only by the holder of the claim. If it was lost, the stored outcome stays as it is.
      const finish = (patch: OperationPatch) => lease && token !== null ? lease.finish(id, token, patch) : this.store.transition(id, "executing", patch);
      const heartbeat = setInterval(() => {
        void (lease && token !== null ? lease.heartbeat(id, token) : this.store.transition(id, "executing", { status: "executing", updatedAt: new Date().toISOString() })).catch(() => {});
      }, 30_000);
      try {
        const result = await runtime.execute(operation);
        await finish({ ...remoteWriteOutcome(result, operation), updatedAt: new Date().toISOString() });
      } catch {
        await finish({ status: "uncertain", message: "The request was interrupted. The remote change may have completed; inspect it before retrying.", updatedAt: new Date().toISOString() });
      } finally {
        clearInterval(heartbeat);
        await lease?.expire();
      }
      return this.owned(threadId, id);
    });
  }

  private async withExecutionFence<T>(id: string, action: () => Promise<T>): Promise<T> {
    activeExecutions.set(id, (activeExecutions.get(id) ?? 0) + 1);
    try {
      return await action();
    } finally {
      const remaining = (activeExecutions.get(id) ?? 1) - 1;
      if (remaining === 0) activeExecutions.delete(id);
      else activeExecutions.set(id, remaining);
    }
  }
}

/** Code-unit order keeps the canonical request hash identical in every locale. */
function compareKeys(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

export function canonical<T>(value: T): T {
  if (Array.isArray(value)) return value.map(canonical) as T;
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).sort(([a], [b]) => compareKeys(a, b)).map(([key, item]) => [key, canonical(item)])) as T;
  return value;
}
async function proposalId(value: unknown): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(canonical(value))));
  const bytes = new Uint8Array(digest).slice(0, 16);
  bytes[6] = (bytes[6] & 15) | 128;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
function genericRecoveryRead(operation: ConnectorOperation, externalId: string, connector?: DesktopConnectorDescriptor): ConnectorWriteRequest {
    const resources = connector?.metadata?.persistence?.resources ?? [];
    if (resources.length !== 1) throw new Error("Select a connector-specific resource verifier before reconciliation.");
    const action = connector?.actions.find((item) => item.id === resources[0].readActionId && item.riskLevel === "read");
    if (!action) throw new Error("Resource verification is unavailable.");
    if (operation.input.id !== undefined && String(operation.input.id) !== externalId) throw new Error("Verify the exact targeted resource.");
    const id = action.fields.find((field) => field.key === "id")?.type === "number" ? Number(externalId) : externalId;
    return { connectionId: operation.connectionId, actionId: action.id, input: jsonInputObjectSchema.parse(buildConnectorInputSchema(action.fields).parse({ id })) };
}

export function recoveryRead(operation: ConnectorOperation, externalId: string, connector?: DesktopConnectorDescriptor): ConnectorWriteRequest {
  if (operation.connectorId !== "itop" && operation.connectorId !== "outline") return genericRecoveryRead(operation, externalId, connector);
  if (operation.connectorId === "itop") {
    const id = Number(externalId);
    if (!/^\d+$/.test(externalId) || !Number.isSafeInteger(id) || id < 1) throw new Error("Use the exact numeric iTop resource ID.");
    if (operation.actionId !== "create_object" && id !== Number(operation.input.id)) throw new Error("Verify the exact resource targeted by this operation.");
    return { connectionId: operation.connectionId, actionId: "get_object", input: { class: operation.input.class, id, outputFields: "*" } };
  }
  if (operation.actionId !== "create_document" && externalId !== operation.input.id) throw new Error("Verify the exact document targeted by this operation.");
  return { connectionId: operation.connectionId, actionId: "get_document", input: { id: externalId } };
}

/**
 * iTop REST codes it returns before running the operation: authentication, missing or invalid parameters, unknown
 * version or verb, and the class rights check (webservices/rest.php, core/restservices.class.inc.php). Code 100 can
 * come after the object was written, so it is not here.
 */
/**
 * A proposal that was cancelled, or failed without writing, changed nothing remote. Asking again for the same content
 * then proposes it anew instead of returning the closed proposal.
 */
export function proposalChangedNothing(status: ConnectorOperation["status"]): boolean {
  return status === "cancelled" || status === "failed";
}

const ITOP_REFUSED_BEFORE_WRITE = new Set([1, 2, 3, 4, 5, 6, 10, 11]);
const UNCONFIRMED = "The remote system did not confirm success. Inspect the remote resource before retrying.";
/**
 * iTop answers code 100 both before and after it saves a ticket. This text only comes from resolving the submitted fields
 * (RestUtils::FindObjectFromKey), which iTop finishes for every field before it saves the new object.
 */
const ITOP_FIELD_LOOKUP_REFUSAL = /^Error: (\w+): (?:\w+: )*(?:No item found (?:with criteria|for query): |Several items found \(\d+\) (?:with criteria|for query): |Invalid object \w+::)/;

function refusedItopFieldLookup(data: DesktopConnectorExecutionResult["data"], input: JsonObject | undefined): boolean {
  const { code, message } = (data ?? {}) as { code?: unknown; message?: unknown };
  if (code !== 100 || typeof message !== "string") return false;
  const field = ITOP_FIELD_LOOKUP_REFUSAL.exec(message)?.[1];
  const fields = input?.fields;
  return field !== undefined && typeof fields === "object" && fields !== null && Object.hasOwn(fields, field);
}

/**
 * A remote system that clearly refused the request did not apply it, so the write failed with a reason the engineer can act on.
 * Anything else (a 5xx, a timeout, an unknown answer) stays uncertain and is never shown as success.
 * An iTop ticket create is stricter: only iTop's own refusal before writing counts as failed, which is a refusal code or a
 * submitted field that names a record iTop could not find. A gateway's HTTP 4xx does not prove that iTop did not create the
 * ticket, so it stays uncertain until the engineer checks.
 */
export function remoteWriteOutcome(result: DesktopConnectorExecutionResult, request?: { connectorId: string; actionId: string; input?: JsonObject }): Pick<ConnectorOperation, "status" | "result" | "message"> {
  if (result.ok) return { status: "succeeded", result: result.data, message: undefined };
  if (request?.connectorId === "itop") {
    const code = (result.data as { code?: unknown } | undefined)?.code;
    if (typeof code === "number" && ITOP_REFUSED_BEFORE_WRITE.has(code)) return { status: "failed", result: result.data, message: REFUSED_BEFORE_WRITE };
    if (request.actionId === "create_object" && refusedItopFieldLookup(result.data, request.input)) return { status: "failed", result: result.data, message: REFUSED_BEFORE_WRITE };
    if (request.actionId === "create_object") return { status: "uncertain", result: result.data, message: UNCONFIRMED };
  }
  const refused = [400, 401, 403, 404, 409, 422, 429].includes(result.status);
  const reasons = new Map([[401, "credentials_rejected"], [403, "credentials_rejected"], [409, "stale_resource"]]);
  if (!refused) return { status: "uncertain", result: result.data, message: UNCONFIRMED };
  return { status: "failed", result: result.data, message: reasons.get(result.status) ?? "remote_rejected" };
}

const itopAttributeName = /^[A-Za-z]\w*$/;

function validateTicketFields(mapping: ItopTicketMapping, request: ConnectorWriteRequest, fields: JsonObject) {
  const operations: Array<keyof ItopTicketMapping["requiredFields"]> = [];
  if (request.actionId === "create_object") operations.push("create");
  for (const operation of ["acknowledge", "assign", "resolve", "close"] as const) {
    if (request.actionId === "apply_stimulus" && request.input.stimulus === mapping.stimuli[operation]?.stimulus) operations.push(operation);
  }
  const logFields: Array<["internal_log" | "public_log", string]> = [["internal_log", mapping.internalLogField], ...itopPublicLogFields(mapping).map((field): ["public_log", string] => ["public_log", field])];
  for (const [operation, field] of logFields) {
    if (field in fields) {
      operations.push(operation);
      z.object({ add_item: z.object({ message: z.string().trim().min(1), format: z.literal("text") }).strict() }).strict().parse(fields[field]);
    }
  }
  if (Object.keys(fields).some((field) => !itopAttributeName.test(field))) throw new Error("Use only iTop attribute names as ticket fields.");
  const missing = operations.flatMap((operation) => mapping.requiredFields[operation]).filter((key) => {
    const value = fields[Object.hasOwn(mapping.fields, key) ? mapping.fields[key] : key];
    return value === undefined || value === null || value === "";
  });
  if (missing.length) throw new Error(`Required ticket fields are missing: ${Array.from(new Set(missing)).join(", ")}`);
}
