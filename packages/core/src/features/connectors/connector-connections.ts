import { jsonInputObjectSchema, jsonObjectSchema } from "../../shared/json";
import { hasConnectorCredentials, requireConnectorPersistence, validateConnectorConnectionShape } from "@bitsentry/connector-sdk";
import { itopTicketMappingSchema } from "./itop-ticket-mapping";
import { z } from "zod";
import type { DesktopConnectorDescriptor } from "./connectors.types";

export const connectorConnectorIdSchema = z.string().regex(/^[a-z][a-z0-9._-]{0,99}$/);
export const connectorConnectionInputSchema = z.object({
  id: z.uuid(),
  name: z.string().trim().min(1).max(100),
  connectorId: connectorConnectorIdSchema,
  enabled: z.boolean().default(true),
  configVersion: z.number().int().positive().optional(),
  config: jsonObjectSchema.optional(),
  ticketMapping: itopTicketMappingSchema.optional(),
  /** Changes on every save of a stored connection, so an approval can tell that credentials or settings were edited. */
  revision: z.string().max(100).optional(),
  auth: z.record(z.string(), z.string().max(16_384)),
}).strict();
export const desktopConnectorConnectionInputSchema = connectorConnectionInputSchema.extend({
  config: jsonInputObjectSchema.optional(),
});
export type DesktopConnectorConnectionInput = z.infer<typeof desktopConnectorConnectionInputSchema>;
export type ConnectorConnectionInput = z.infer<typeof connectorConnectionInputSchema>;

export const connectorConnectionSchema = connectorConnectionInputSchema.omit({ auth: true }).extend({
  target: z.string(),
  authMode: z.enum(["token", "username_password"]),
  availability: z.enum(["configured", "disabled", "connector_unavailable", "credentials_missing", "destination_blocked"]),
  actions: z.array(z.object({ id: z.string(), title: z.string(), riskLevel: z.enum(["read", "write"]) })),
});
export type ConnectorConnection = z.infer<typeof connectorConnectionSchema>;

function validateVersionedConnection(connection: ConnectorConnectionInput, connector?: DesktopConnectorDescriptor | null): ConnectorConnectionInput {
  if (!connector || connector.id !== connection.connectorId) throw new Error("Connector configuration is unavailable.");
  const config = jsonObjectSchema.parse(validateConnectorConnectionShape(connector, connection.configVersion ?? 0, connection.config));
  const contract = requireConnectorPersistence(connector);
  config[contract.destinationField] = normalizeConnectorTarget(config[contract.destinationField]);
  const fields = new Map(connector.auth.fields.map((field) => [field.key, field]));
  if (Object.keys(connection.auth).some((key) => !fields.has(key))) throw new Error("Unknown credential field.");
  if (!hasConnectorCredentials(connector, connection.auth)) throw new Error("Connection credentials are incomplete.");
  if (connector.id !== "itop") return { ...connection, config, ticketMapping: undefined };
  // A ticket mapping sent beside the configuration is merged into it; one given inside the configuration wins.
  const ticketMapping = config.ticketMapping === undefined ? connection.ticketMapping : z.object({ ticketMapping: itopTicketMappingSchema }).parse(config).ticketMapping;
  return { ...connection, config: ticketMapping === undefined || config.ticketMapping !== undefined ? config : { ...config, ticketMapping }, ticketMapping };
}

/** The destination must be HTTPS without credentials, query or fragment. */
export function normalizeConnectorTarget(value: unknown): string {
  const url = new URL(typeof value === "string" ? value : "");
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new Error("Connection URL must be HTTPS without embedded credentials, query, or fragment.");
  }
  let target = url.href;
  while (target.endsWith("/")) { target = target.slice(0, -1); }
  return target;
}

export function validateConnectorConnection(input: unknown, connector?: DesktopConnectorDescriptor | null): ConnectorConnectionInput {
  const connection = connectorConnectionInputSchema.parse(input);
  if (connection.config !== undefined) return validateVersionedConnection(connection, connector);
  // Compatibility decoder for connections from the original chat stack; removed after backfill.
  if (!["itop", "outline"].includes(connection.connectorId)) throw new Error("Versioned connector configuration is required.");
  let allowed = ["apiBase", "accessToken"];
  if (connection.connectorId === "itop") {
    allowed = ["baseUrl", "authToken", "username", "password"];
  }
  if (Object.keys(connection.auth).some((key) => !allowed.includes(key))) {
    throw new Error("Connection contains an unsupported credential field.");
  }
  const endpoint = connection.connectorId === "itop" ? connection.auth.baseUrl : connection.auth.apiBase;
  normalizeConnectorTarget(endpoint);
  if (!hasConnectionCredentials(connection)) throw new Error("Connection credentials are incomplete.");
  return connection;
}

export function hasConnectionCredentials(connection: ConnectorConnectionInput, connector?: DesktopConnectorDescriptor | null): boolean {
  if (connection.config !== undefined) return connector != null ? hasConnectorCredentials(connector, connection.auth) : Object.values(connection.auth).some((value) => value.trim().length > 0);
  const present = (key: string) => (connection.auth[key]?.trim().length ?? 0) > 0;
  if (connection.connectorId === "itop") {
      return present("baseUrl") && (present("authToken") || (present("username") && present("password")));
    }
    return present("apiBase") && present("accessToken");
}

function connectorAvailability(
  connection: ConnectorConnectionInput,
  connector: DesktopConnectorDescriptor | null | undefined,
  target: string,
): ConnectorConnection["availability"] {
  if (!connection.enabled) return "disabled";
  if (!target || !hasConnectionCredentials(connection, connector)) return "credentials_missing";
  return connector == null ? "connector_unavailable" : "configured";
}

/** Explicit projection: auth must never be spread into a model-visible descriptor. */
export function describeConnectorConnection(
  connection: ConnectorConnectionInput,
  connector?: DesktopConnectorDescriptor | null,
): ConnectorConnection {
  let target = "";
  try {
    // The target is read from the endpoint that requests really use, never from a stored copy.
    const authDestinationField = connection.connectorId === "itop" ? "baseUrl" : "apiBase";
    let destination: unknown = connection.auth[authDestinationField];
    if (connection.config !== undefined) {
      const destinationField = connector?.metadata?.persistence?.destinationField ?? "endpoint";
      destination = connection.config[destinationField];
    }
    const url = new URL(typeof destination === "string" ? destination : "");
    target = `${url.origin}${url.pathname}`;
  } catch { /* Invalid endpoints are reported as unavailable. */ }
  const usesUsernamePassword =
    connection.connectorId === "itop" &&
    !(connection.auth.authToken?.trim()) &&
    Boolean(connection.auth.username?.trim() && connection.auth.password?.trim());
  let authMode: "token" | "username_password" = "token";
  if (usesUsernamePassword) {
    authMode = "username_password";
  }
  return {
    id: connection.id,
    name: connection.name,
    connectorId: connection.connectorId,
    enabled: connection.enabled,
    target,
    authMode,
    config: connection.config ?? { endpoint: target, ...(connection.ticketMapping ? { ticketMapping: connection.ticketMapping } : {}) },
    configVersion: connection.configVersion ?? 1,
    ticketMapping: connection.ticketMapping,
    revision: connection.revision,
    availability: connectorAvailability(connection, connector, target),
    actions: connector?.actions.map(({ id, title, riskLevel }) => ({ id, title, riskLevel })) ?? [],
  };
}

export type ConnectorDestinationPolicy = Readonly<Record<string, string | undefined>>;

/** Apply host-owned exact destination allowlists before a connection is exposed or executed. */
export function applyConnectorDestinationPolicy(
  connection: ConnectorConnection,
  policy: ConnectorDestinationPolicy,
): ConnectorConnection {
  if (connection.availability !== "configured") return connection;
  try {
    const target = normalizeConnectorTarget(connection.target);
    const configured = policy[connection.connectorId];
    const allowed = (configured ?? "").split(",").map((value) => value.trim()).filter(Boolean).map(normalizeConnectorTarget);
    if (allowed.includes(target) || (connection.connectorId === "outline" && target === "https://app.getoutline.com/api")) return connection;
  } catch { /* Invalid host policy blocks the connection. */ }
  return { ...connection, availability: "destination_blocked" };
}

/**
 * An edit that supplies no credential keeps the stored ones, so renaming a connection or changing a non-secret setting
 * never drops them. Credentials are carried only while the destination stays the same: a changed destination must be
 * given its own credentials, so stored secrets are never sent to a host the engineer did not enter them for.
 */
export function keepStoredCredentials(input: ConnectorConnectionInput, existing: ConnectorConnectionInput | undefined, connector?: DesktopConnectorDescriptor | null): ConnectorConnectionInput {
  if (existing === undefined || input.config === undefined || Object.values(input.auth).some((value) => value.trim().length > 0)) return input;
  if (describeConnectorConnection(existing, connector).target !== describeConnectorConnection(input, connector).target) return input;
  return { ...input, auth: existing.auth };
}
