import { z } from "zod";
import { ticketDeadlinesSchema } from "./ticket-deadlines";

const identifier = z.string().regex(/^[A-Za-z]\w*$/).max(100);
const lifecycleTransitionSchema = z.object({
  stimulus: identifier,
  /** Source states this transition is allowed from, as stored in the connection's status field. */
  from: z.array(z.string().trim().min(1).max(100)).min(1).max(50).optional(),
}).strict();
export const ticketWriteOperationSchema = z.enum(["create", "acknowledge", "assign", "internal_log", "public_log", "resolve", "close"]);
export type TicketWriteOperation = z.infer<typeof ticketWriteOperationSchema>;
export const itopTicketMappingSchema = z.object({
  className: identifier,
  referenceField: identifier.default("ref"),
  titleField: identifier.default("title"),
  internalLogField: identifier.default("private_log"),
  publicLogField: identifier.default("public_log"),
  statusField: identifier.default("status"),
  /** States in which a ticket counts as solved, for searching earlier solutions. */
  solvedStates: z.array(z.string().trim().min(1).max(100)).min(1).max(50).default(["resolved", "closed"]),
  /** Short names for iTop attributes. Any other iTop attribute name is accepted too and written unchanged. */
  fields: z.record(identifier, identifier),
  requiredFields: z.record(ticketWriteOperationSchema, z.array(identifier).max(50)),
  defaults: z.record(identifier, z.union([z.string(), z.number(), z.boolean(), z.null()])).default({}),
  /**
   * The iTop attribute that records how a request arrived (`origin` on a stock UserRequest). When set, a ticket created
   * from a customer report records the report's channel there instead of the iTop default (`phone`).
   */
  originField: identifier.optional(),
  /** The origin value for each report channel, overriding `DEFAULT_CHANNEL_ORIGINS`. An unlisted channel keeps the iTop default. */
  channelOrigins: z.object({
    whatsapp: z.string().trim().min(1).max(100).optional(),
    email: z.string().trim().min(1).max(100).optional(),
    phone: z.string().trim().min(1).max(100).optional(),
    other: z.string().trim().min(1).max(100).optional(),
  }).strict().optional(),
  /** L1 response and L2 acknowledgement deadlines shown on linked ticket cards. Absent: no deadlines are tracked. */
  deadlines: ticketDeadlinesSchema.optional(),
  stimuli: z.object({
    acknowledge: lifecycleTransitionSchema.optional(),
    assign: lifecycleTransitionSchema.optional(),
    resolve: lifecycleTransitionSchema.optional(),
    close: lifecycleTransitionSchema.optional(),
  }).strict(),
}).strict();
export type ItopTicketMapping = z.infer<typeof itopTicketMappingSchema>;

/** iTop class names match without regard to case. */
export function sameItopClass(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}
const sameClass = sameItopClass;

/** The stock iTop ticket classes. iTop matches class names without regard to case. */
const STOCK_ITOP_TICKET_CLASSES = ["UserRequest", "Incident", "Problem", "Change", "NormalChange", "RoutineChange", "EmergencyChange"];
const STOCK_ITOP_CHANGE_CLASSES = ["Change", "NormalChange", "RoutineChange", "EmergencyChange"];

/** Whether a class names a ticket: the class the connection maps, or a stock ticket class. */
export function isItopTicketClass(configured: ItopTicketMapping | undefined, className: string): boolean {
  return [...(configured === undefined ? [] : [configured.className]), "Ticket", ...STOCK_ITOP_TICKET_CLASSES].some((ticketClass) => sameClass(ticketClass, className));
}

/**
 * `Ticket` is the parent of every ticket class. iTop applies a write on it by the object's real class, so the rules for
 * that class would not be known before the write.
 */
export function isItopParentTicketClass(className: string): boolean {
  return sameClass(className, "Ticket");
}

/**
 * The stock iTop ticket model, used for every class a connection does not map itself. No source states are listed: iTop
 * refuses a transition the ticket's current state does not allow, and names the attributes a transition still needs.
 * A stock Change closes with `ev_finish` and has no resolve step.
 */
export function stockItopTicketMapping(requestedClass: string): ItopTicketMapping {
  const className = STOCK_ITOP_TICKET_CLASSES.find((stockClass) => sameClass(stockClass, requestedClass)) ?? requestedClass;
  const change = STOCK_ITOP_CHANGE_CLASSES.some((changeClass) => sameClass(changeClass, className));
  const changeStimuli = { assign: { stimulus: "ev_assign" }, close: { stimulus: "ev_finish" } };
  const ticketStimuli = { assign: { stimulus: "ev_assign" }, resolve: { stimulus: "ev_resolve" }, close: { stimulus: "ev_close" } };
  return itopTicketMappingSchema.parse({
    className,
    ...(["UserRequest", "Incident"].some((requestClass) => sameClass(requestClass, className)) ? { originField: "origin" } : {}),
    fields: {
      title: "title", description: "description", organization: "org_id", caller: "caller_id", team: "team_id", agent: "agent_id",
      service: "service_id", service_subcategory: "servicesubcategory_id", impact: "impact", urgency: "urgency",
      solution: "solution", resolution_code: "resolution_code", pending_reason: "pending_reason",
    },
    requiredFields: Object.fromEntries(ticketWriteOperationSchema.options.map((operation) => [operation, []])),
    stimuli: change ? changeStimuli : ticketStimuli,
  });
}

/** The attributes that write the customer-visible log: the stock `public_log` and the one the mapping names. */
export function itopPublicLogFields(mapping: ItopTicketMapping): string[] {
  return [...new Set(["public_log", mapping.publicLogField])];
}

/** The connection's own mapping for its class; the stock iTop model for any other class, or when it maps none. */
export function itopTicketMappingFor(configured: ItopTicketMapping | undefined, className?: string): ItopTicketMapping {
  if (configured !== undefined && (className === undefined || sameClass(className, configured.className))) return configured;
  return stockItopTicketMapping(className ?? "UserRequest");
}

/** Stock iTop `origin` values (in_person, chat, mail, phone, portal, monitoring) for each report channel. */
export const DEFAULT_CHANNEL_ORIGINS: Readonly<Record<"whatsapp" | "email" | "phone", string>> = { whatsapp: "chat", email: "mail", phone: "phone" };

/** The origin to record for a report channel, or undefined when the connection has no origin field or no value for it. */
export function customerReportOrigin(mapping: ItopTicketMapping, channel: "whatsapp" | "email" | "phone" | "other"): { field: string; value: string } | undefined {
  if (mapping.originField === undefined) return undefined;
  const value = mapping.channelOrigins?.[channel] ?? (channel === "other" ? undefined : DEFAULT_CHANNEL_ORIGINS[channel]);
  return value === undefined ? undefined : { field: mapping.originField, value };
}
