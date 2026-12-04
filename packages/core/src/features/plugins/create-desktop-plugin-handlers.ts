import type { JsonObject } from "../../shared/json";
import { userInfo } from "node:os";
import { linkedResourceInputSchema } from "./integration-resources";
import { customerReportIntakeAnswerInputSchema, customerReportIntakeDismissInputSchema } from "./customer-report-intake";
import { z } from "zod";
import { desktopIntegrationConnectionInputSchema } from "./integration-connections";
import { isInternalStoredAuthKey } from "./integration-store-keys";
import type {
  DesktopPluginDescriptor,
  DesktopPluginExecutionRequest,
  DesktopPluginFieldType,
  DesktopPluginInstallFromArtifactRequest,
} from "./plugins.types";
import {
  NOOP_DESKTOP_PLUGIN_STORED_AUTH_STORE,
  type DesktopPluginStoredAuthRecord,
  type DesktopPluginStoredAuthValue,
  type DesktopPluginStoredAuthStore,
} from "./desktop-plugin-auth-store";
import { createDesktopNodePluginRuntimeService } from "./desktop-plugin-runtime.node";
import {
  fetchPluginIndex,
  installPluginFromIndex,
} from "./desktop-plugin-index";

function asPayloadRecord(payload: unknown): JsonObject {
  if (payload !== null && typeof payload === "object" && !Array.isArray(payload)) {
    return payload as JsonObject;
  }

  return {};
}

/** Stored-auth handlers take a caller-chosen id; internal BitSentry records are off limits. */
function readStoredAuthPluginId(payload: unknown): string {
  const pluginId = readRequiredPluginId(payload);
  if (isInternalStoredAuthKey(pluginId)) throw new Error("This storage id is reserved.");
  return pluginId;
}

function readRequiredPluginId(payload: unknown): string {
  const pluginId = asPayloadRecord(payload).pluginId;
  if (typeof pluginId !== "string") {
    throw new Error("pluginId is required");
  }

  const normalized = pluginId.trim();
  if (normalized.length === 0) {
    throw new Error("pluginId is required");
  }

  return normalized;
}

function readRequiredName(payload: unknown): string {
  const name = asPayloadRecord(payload).name;
  if (typeof name !== "string" || name.trim().length === 0) {
    throw new Error("name is required");
  }

  return name.trim();
}

function readOptionalIndexUrl(payload: unknown): string | undefined {
  const indexUrl = asPayloadRecord(payload).indexUrl;
  if (typeof indexUrl !== "string" || indexUrl.trim().length === 0) {
    return undefined;
  }

  return indexUrl.trim();
}

function readAuthRecord(payload: unknown): JsonObject {
  const auth = asPayloadRecord(payload).auth;
  if (auth !== null && typeof auth === "object" && !Array.isArray(auth)) {
    return auth as JsonObject;
  }

  return {};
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

function normalizeStringAuthValue(
  value: unknown,
): DesktopPluginStoredAuthValue | undefined {
  if (typeof value !== "string" || value.trim().length === 0) {
    return undefined;
  }

  return value;
}

function normalizeNumberAuthValue(
  value: unknown,
): DesktopPluginStoredAuthValue | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }

  if (typeof value !== "string" || value.trim().length === 0) {
    return undefined;
  }

  const numeric = Number(value);
  if (Number.isFinite(numeric)) {
    return numeric;
  }

  return undefined;
}

function normalizeBooleanAuthValue(
  value: unknown,
): DesktopPluginStoredAuthValue | undefined {
  if (typeof value === "boolean") {
    return value;
  }

  if (value === "true") {
    return true;
  }

  if (value === "false") {
    return false;
  }

  return undefined;
}

function normalizeStringArrayItems(items: string[]): string[] | undefined {
  if (items.length === 0) {
    return undefined;
  }

  return items;
}

function normalizeStringArrayAuthValue(value: unknown): string[] | undefined {
  if (Array.isArray(value)) {
    return normalizeStringArrayItems(
      value
        .filter((item): item is string => typeof item === "string")
        .map((item) => item.trim())
        .filter((item) => item.length > 0),
    );
  }

  if (typeof value !== "string" || value.trim().length === 0) {
    return undefined;
  }

  return normalizeStringArrayItems(
    value
      .split(/\r?\n|,/)
      .map((item) => item.trim())
      .filter((item) => item.length > 0),
  );
}

function normalizeJsonAuthValue(
  value: unknown,
): DesktopPluginStoredAuthValue | undefined {
  try {
    return JSON.parse(JSON.stringify(value)) as DesktopPluginStoredAuthValue;
  } catch {
    return undefined;
  }
}

function normalizeStoredAuthValue(
  fieldType: DesktopPluginFieldType,
  value: unknown,
): DesktopPluginStoredAuthValue | undefined {
  switch (fieldType) {
    case "string":
      return normalizeStringAuthValue(value);
    case "number":
      return normalizeNumberAuthValue(value);
    case "boolean":
      return normalizeBooleanAuthValue(value);
    case "string_array":
      return normalizeStringArrayAuthValue(value);
    case "json":
      return normalizeJsonAuthValue(value);
  }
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
    }),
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

      const auth = readAuthRecord(payload);
      const allowedKeys = new Set(plugin.auth.fields.map((field) => field.key));
      const normalized: DesktopPluginStoredAuthRecord = {};
      const existing = await storedAuthStore.get(pluginId);
      for (const field of plugin.auth.fields) {
        if (field.secret === true && existing[field.key] !== undefined) {
          normalized[field.key] = existing[field.key];
        }
      }
      for (const [key, value] of Object.entries(auth)) {
        if (!allowedKeys.has(key)) {
          continue;
        }

        const field = plugin.auth.fields.find((entry) => entry.key === key);
        if (field === undefined) {
          continue;
        }

        const normalizedValue = normalizeStoredAuthValue(field.type, value);
        if (normalizedValue !== undefined) {
          normalized[key] = normalizedValue;
        }
      }

      return publicStoredAuth(
        plugin,
        await storedAuthStore.set(pluginId, normalized),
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
      const { entries, indexUrl } = await fetchPluginIndex(
        readOptionalIndexUrl(payload),
      );

      return {
        indexUrl,
        data: entries.map((entry) => ({
          ...entry,
          installed: service.getPlugin(entry.name) !== null,
        })),
      };
    },
    "plugins:installFromIndex": (payload: unknown) =>
      installPluginFromIndex({
        runtime: service,
        name: readRequiredName(payload),
        indexUrl: readOptionalIndexUrl(payload),
      }),
    "plugins:execute": (payload: unknown) =>
      service.executeAction(payload as DesktopPluginExecutionRequest),
  };
}
