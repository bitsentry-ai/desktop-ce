import { asRecord, asString } from "../../shared/values";
import { userInfo } from "node:os";
import { linkedResourceInputSchema } from "./connector-resources";
import { customerReportIntakeAnswerInputSchema, customerReportIntakeDismissInputSchema } from "./customer-report-intake";
import { z } from "zod";
import { desktopConnectorConnectionInputSchema } from "./connector-connections";
import { isInternalStoredAuthKey } from "./connector-store-keys";
import type {
  DesktopConnectorDescriptor,
  DesktopConnectorExecutionRequest,
  DesktopConnectorInstallFromArtifactRequest,
} from "./connectors.types";
import {
  NOOP_DESKTOP_CONNECTOR_STORED_AUTH_STORE,
  type DesktopConnectorStoredAuthRecord,
  type DesktopConnectorStoredAuthStore,
} from "./desktop-connector-auth-store";
import { createDesktopNodeConnectorRuntimeService, parseStoredFieldValue } from "./desktop-connector-runtime.node";
import {
  fetchConnectorIndex,
  installConnectorFromIndex,
} from "./desktop-connector-index";

/** Stored-auth handlers take a caller-chosen id; internal BitSentry records are off limits. */
function readStoredAuthConnectorId(payload: unknown): string {
  const connectorId = readRequiredConnectorId(payload);
  if (isInternalStoredAuthKey(connectorId)) throw new Error("This storage id is reserved.");
  return connectorId;
}

function readRequiredConnectorId(payload: unknown): string {
  const connectorId = asString(asRecord(payload).connectorId).trim();
  if (connectorId.length === 0) throw new Error("connectorId is required");
  return connectorId;
}

function publicStoredAuth(
  connector: DesktopConnectorDescriptor,
  values: DesktopConnectorStoredAuthRecord,
): DesktopConnectorStoredAuthRecord {
  const result: DesktopConnectorStoredAuthRecord = {};
  for (const field of connector.auth.fields) {
    if (field.secret === true || values[field.key] === undefined) continue;
    result[field.key] = values[field.key];
  }
  return result;
}

function localSubmitter(): string {
  try {
    const name = userInfo().username.trim();
    return name.length > 0 ? name.slice(0, 200) : "local-profile";
  } catch {
    return "local-profile";
  }
}

export function createDesktopConnectorHandlers(
  service = createDesktopNodeConnectorRuntimeService(),
  storedAuthStore: DesktopConnectorStoredAuthStore = NOOP_DESKTOP_CONNECTOR_STORED_AUTH_STORE,
){
  return {
    "connectors:selectResource": async (payload: unknown) => {
      const input = z.object({ threadId: z.string().min(1), connectionId: z.uuid(), resourceType: z.string().min(1).max(100), externalId: z.string().min(1).max(200), selected: z.boolean() }).strict().parse(payload);
      await service.getConnectorResources().select(input.threadId, input.connectionId, input.resourceType, input.externalId, input.selected);
      return { ok: true };
    },
    "connectors:refreshResource": (payload: unknown) => service.refreshConnectorResource(linkedResourceInputSchema.parse(payload)),
    "connectors:listResources": (payload: unknown) => service.refreshConnectorResources(z.object({ threadId: z.string().min(1) }).strict().parse(payload).threadId),
    "connectors:renewOperation": (payload: unknown) => {
      const input = z.object({ threadId: z.string().min(1), id: z.uuid() }).strict().parse(payload);
      return service.getConnectorOperations().renew(input.threadId, input.id);
    },
    "connectors:reconcileOperation": (payload: unknown) => {
      const input = z.object({ threadId: z.string().min(1), id: z.uuid(), applied: z.boolean(), confirmed: z.boolean(), externalId: z.string().min(1).max(200).optional() }).strict().parse(payload);
      return service.getConnectorOperations().reconcile(input.threadId, input.id, input.applied, input.confirmed, input.externalId);
    },
    "connectors:listOperations": (payload: unknown) => service.getConnectorOperations().list(z.object({ threadId: z.string().min(1) }).parse(payload).threadId),
    "connectors:approveOperation": (payload: unknown) => {
      const input = z.object({ threadId: z.string().min(1), id: z.uuid(), closeRequested: z.boolean().default(false) }).strict().parse(payload);
      return service.getConnectorOperations().approve(input.threadId, input.id, input.closeRequested);
    },
    "connectors:cancelOperation": (payload: unknown) => {
      const input = z.object({ threadId: z.string().min(1), id: z.uuid() }).strict().parse(payload);
      return service.getConnectorOperations().cancel(input.threadId, input.id);
    },
    "connectors:getCustomerReportIntake": (payload: unknown) => service.getCustomerReportIntake().latest(z.object({ threadId: z.string().min(1) }).strict().parse(payload).threadId),
    // Desktop is a single local profile; the OS account names who submitted the report.
    "connectors:answerCustomerReportIntake": (payload: unknown) => service.getCustomerReportIntake().answer(customerReportIntakeAnswerInputSchema.parse(payload), localSubmitter()),
    "connectors:dismissCustomerReportIntake": (payload: unknown) => service.getCustomerReportIntake().dismiss(customerReportIntakeDismissInputSchema.parse(payload)),
    "connectors:listConnections": () => service.listConnectorConnections(),
    "connectors:saveConnection": async (payload: unknown) => {
      await service.saveConnectorConnection(desktopConnectorConnectionInputSchema.parse(payload));
      return { ok: true };
    },
    "connectors:removeConnection": async (payload: unknown) => {
      const id = (payload as { id: string }).id;
      await service.removeConnectorConnection(id);
      return { ok: true };
    },
    "connectors:list": () => Promise.resolve({
      data: service.listConnectors(),
      damaged: service.getDamagedConnectors().map(({ id, reason }) => ({ id, reason })),
    }),
    "connectors:removeDamaged": async (payload: unknown) => {
      await service.removeDamagedConnector(readRequiredConnectorId(payload));
      return { ok: true };
    },
    "connectors:get": (payload: unknown) => {
      const connectorId = readRequiredConnectorId(payload);

      return Promise.resolve(service.getConnector(connectorId));
    },
    "connectors:getStoredAuth": async (payload: unknown) => {
      const connectorId = readStoredAuthConnectorId(payload);

      const connector = service.getConnector(connectorId);
      if (connector === null) {
        throw new Error(`Unknown connector: ${connectorId}`);
      }

      return publicStoredAuth(connector, await storedAuthStore.get(connectorId));
    },
    "connectors:updateStoredAuth": async (payload: unknown) => {
      const connectorId = readStoredAuthConnectorId(payload);

      const connector = service.getConnector(connectorId);
      if (connector === null) {
        throw new Error(`Unknown connector: ${connectorId}`);
      }

      const auth = asRecord(asRecord(payload).auth);
      const existing = await storedAuthStore.get(connectorId);
      const next: DesktopConnectorStoredAuthRecord = {};
      for (const field of connector.auth.fields) {
        const value = auth[field.key] ?? "";
        if (typeof value !== "string" || value.trim() !== "") {
          const parsed = parseStoredFieldValue(field, value);
          // JSON stays as it was typed, because reading it parses it again.
          next[field.key] = field.type === "json" ? value : parsed;
        } else if (field.secret === true && existing[field.key] !== undefined) {
          next[field.key] = existing[field.key];
        }
      }

      return publicStoredAuth(
        connector,
        await storedAuthStore.set(connectorId, next),
      );
    },
    "connectors:clearStoredAuth": async (payload: unknown) => {
      const connectorId = readStoredAuthConnectorId(payload);

      await storedAuthStore.clear(connectorId);
      return { success: true };
    },
    "connectors:installFromArtifact": (payload: unknown) =>
      service.installFromArtifact(
        payload as DesktopConnectorInstallFromArtifactRequest,
      ),
    "connectors:listAvailable": async () => {
      const { entries, indexUrl } = await fetchConnectorIndex();

      return {
        indexUrl,
        data: entries.map((entry) => ({
          ...entry,
          installed: service.getConnector(entry.name) !== null,
        })),
      };
    },
    "connectors:installFromIndex": (payload: unknown) => {
      const { name } = payload as { name: string };
      return installConnectorFromIndex({ runtime: service, name });
    },
    "connectors:execute": (payload: unknown) =>
      service.executeAction(payload as DesktopConnectorExecutionRequest),
  };
}
