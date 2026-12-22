import { asRecord, asString } from "../../shared/values";
import { userInfo } from "node:os";
import { linkedResourceInputSchema } from "./integration-resources";
import { customerReportIntakeAnswerInputSchema, customerReportIntakeDismissInputSchema } from "./customer-report-intake";
import { z } from "zod";
import { desktopIntegrationConnectionInputSchema } from "./integration-connections";
import { isInternalStoredAuthKey } from "./integration-store-keys";
import type {
  DesktopPluginDescriptor,
  DesktopPluginExecutionRequest,
  DesktopPluginInstallFromArtifactRequest,
} from "./plugins.types";
import {
  NOOP_DESKTOP_PLUGIN_STORED_AUTH_STORE,
  type DesktopPluginStoredAuthRecord,
  type DesktopPluginStoredAuthStore,
} from "./desktop-plugin-auth-store";
import { createDesktopNodePluginRuntimeService, parseStoredFieldValue } from "./desktop-plugin-runtime.node";
import {
  fetchPluginIndex,
  installPluginFromIndex,
} from "./desktop-plugin-index";

/** Stored-auth handlers take a caller-chosen id; internal BitSentry records are off limits. */
function readStoredAuthPluginId(payload: unknown): string {
  const pluginId = readRequiredPluginId(payload);
  if (isInternalStoredAuthKey(pluginId)) throw new Error("This storage id is reserved.");
  return pluginId;
}

function readRequiredPluginId(payload: unknown): string {
  const pluginId = asString(asRecord(payload).pluginId).trim();
  if (pluginId.length === 0) throw new Error("pluginId is required");
  return pluginId;
}

function publicStoredAuth(
  plugin: DesktopPluginDescriptor,
  values: DesktopPluginStoredAuthRecord,
): DesktopPluginStoredAuthRecord {
  const result: DesktopPluginStoredAuthRecord = {};
  for (const field of plugin.auth.fields) {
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

export function createDesktopPluginHandlers(
  service = createDesktopNodePluginRuntimeService(),
  storedAuthStore: DesktopPluginStoredAuthStore = NOOP_DESKTOP_PLUGIN_STORED_AUTH_STORE,
){
  return {
    "plugins:selectResource": async (payload: unknown) => {
      const input = z.object({ threadId: z.string().min(1), connectionId: z.uuid(), resourceType: z.string().min(1).max(100), externalId: z.string().min(1).max(200), selected: z.boolean() }).strict().parse(payload);
      await service.getIntegrationResources().select(input.threadId, input.connectionId, input.resourceType, input.externalId, input.selected);
      return { ok: true };
    },
    "plugins:refreshResource": (payload: unknown) => service.refreshIntegrationResource(linkedResourceInputSchema.parse(payload)),
    "plugins:listResources": (payload: unknown) => service.refreshIntegrationResources(z.object({ threadId: z.string().min(1) }).strict().parse(payload).threadId),
    "plugins:renewOperation": (payload: unknown) => {
      const input = z.object({ threadId: z.string().min(1), id: z.uuid() }).strict().parse(payload);
      return service.getIntegrationOperations().renew(input.threadId, input.id);
    },
    "plugins:reconcileOperation": (payload: unknown) => {
      const input = z.object({ threadId: z.string().min(1), id: z.uuid(), applied: z.boolean(), confirmed: z.boolean(), externalId: z.string().min(1).max(200).optional() }).strict().parse(payload);
      return service.getIntegrationOperations().reconcile(input.threadId, input.id, input.applied, input.confirmed, input.externalId);
    },
    "plugins:listOperations": (payload: unknown) => service.getIntegrationOperations().list(z.object({ threadId: z.string().min(1) }).parse(payload).threadId),
    "plugins:approveOperation": (payload: unknown) => {
      const input = z.object({ threadId: z.string().min(1), id: z.uuid(), closeRequested: z.boolean().default(false) }).strict().parse(payload);
      return service.getIntegrationOperations().approve(input.threadId, input.id, input.closeRequested);
    },
    "plugins:cancelOperation": (payload: unknown) => {
      const input = z.object({ threadId: z.string().min(1), id: z.uuid() }).strict().parse(payload);
      return service.getIntegrationOperations().cancel(input.threadId, input.id);
    },
    "plugins:getCustomerReportIntake": (payload: unknown) => service.getCustomerReportIntake().latest(z.object({ threadId: z.string().min(1) }).strict().parse(payload).threadId),
    // Desktop is a single local profile; the OS account names who submitted the report.
    "plugins:answerCustomerReportIntake": (payload: unknown) => service.getCustomerReportIntake().answer(customerReportIntakeAnswerInputSchema.parse(payload), localSubmitter()),
    "plugins:dismissCustomerReportIntake": (payload: unknown) => service.getCustomerReportIntake().dismiss(customerReportIntakeDismissInputSchema.parse(payload)),
    "plugins:listConnections": () => service.listIntegrationConnections(),
    "plugins:saveConnection": async (payload: unknown) => {
      await service.saveIntegrationConnection(desktopIntegrationConnectionInputSchema.parse(payload));
      return { ok: true };
    },
    "plugins:removeConnection": async (payload: unknown) => {
      const id = (payload as { id: string }).id;
      await service.removeIntegrationConnection(id);
      return { ok: true };
    },
    "plugins:list": () => Promise.resolve({
      data: service.listPlugins(),
      damaged: service.getDamagedPlugins().map(({ id, reason }) => ({ id, reason })),
    }),
    "plugins:removeDamaged": async (payload: unknown) => {
      await service.removeDamagedPlugin(readRequiredPluginId(payload));
      return { ok: true };
    },
    "plugins:get": (payload: unknown) => {
      const pluginId = readRequiredPluginId(payload);

      return Promise.resolve(service.getPlugin(pluginId));
    },
    "plugins:getStoredAuth": async (payload: unknown) => {
      const pluginId = readStoredAuthPluginId(payload);

      const plugin = service.getPlugin(pluginId);
      if (plugin === null) {
        throw new Error(`Unknown plugin: ${pluginId}`);
      }

      return publicStoredAuth(plugin, await storedAuthStore.get(pluginId));
    },
    "plugins:updateStoredAuth": async (payload: unknown) => {
      const pluginId = readStoredAuthPluginId(payload);

      const plugin = service.getPlugin(pluginId);
      if (plugin === null) {
        throw new Error(`Unknown plugin: ${pluginId}`);
      }

      const auth = asRecord(asRecord(payload).auth);
      const existing = await storedAuthStore.get(pluginId);
      const next: DesktopPluginStoredAuthRecord = {};
      for (const field of plugin.auth.fields) {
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
        plugin,
        await storedAuthStore.set(pluginId, next),
      );
    },
    "plugins:clearStoredAuth": async (payload: unknown) => {
      const pluginId = readStoredAuthPluginId(payload);

      await storedAuthStore.clear(pluginId);
      return { success: true };
    },
    "plugins:installFromArtifact": (payload: unknown) =>
      service.installFromArtifact(
        payload as DesktopPluginInstallFromArtifactRequest,
      ),
    "plugins:listAvailable": async (payload: unknown) => {
      const { entries, indexUrl } = await fetchPluginIndex((payload as { indexUrl?: string }).indexUrl);

      return {
        indexUrl,
        data: entries.map((entry) => ({
          ...entry,
          installed: service.getPlugin(entry.name) !== null,
        })),
      };
    },
    "plugins:installFromIndex": (payload: unknown) => {
      const { name, indexUrl } = payload as { name: string; indexUrl?: string };
      return installPluginFromIndex({ runtime: service, name, indexUrl });
    },
    "plugins:execute": (payload: unknown) =>
      service.executeAction(payload as DesktopPluginExecutionRequest),
  };
}
