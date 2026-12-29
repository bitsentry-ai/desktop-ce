import type { ErrorSourceType } from "./desktop-error-sources.types";
import type { DesktopConnectorDescriptor, DesktopConnectorRuntimeService } from "../connectors";
import { z } from "zod";

export const errorSourceProviderActionKeySchema = z.enum([
  "buildAuthorizeUrl",
  "exchangeCodeForToken",
  "refreshToken",
  "listOrganizations",
  "listProjects",
  "getProject",
  "queryIssues",
  "listIssues",
  "listIssueEvents",
  "searchAlerts",
]);

export type ErrorSourceProviderActionKey =
  z.infer<typeof errorSourceProviderActionKeySchema>;

function toSnakeCase(action: ErrorSourceProviderActionKey): string {
  return action.replace(/[A-Z]/g, (character) => `_${character.toLowerCase()}`);
}

function resolveConventionalActionId(
  connector: DesktopConnectorDescriptor,
  action: ErrorSourceProviderActionKey,
): string | undefined {
  const snakeCaseAction = toSnakeCase(action);
  const match = connector.actions.find(
    (candidate) => candidate.id === action || candidate.id === snakeCaseAction,
  );

  return match?.id;
}

export function hasErrorSourceProviderAction(
  connector: DesktopConnectorDescriptor,
  action: ErrorSourceProviderActionKey,
): boolean {
  return resolveConventionalActionId(connector, action) !== undefined;
}

export function resolveErrorSourceProviderActionId(input: {
  runtime: DesktopConnectorRuntimeService;
  connectorId: string;
  sourceType: ErrorSourceType;
  action: ErrorSourceProviderActionKey;
}): string {
  const connector = input.runtime.getConnector(input.connectorId);
  if (connector?.metadata?.dataSource?.sourceType === input.sourceType) {
    const actionId = resolveConventionalActionId(connector, input.action);
    if (actionId !== undefined) {
      return actionId;
    }
  }

  throw new Error(
    `Connector "${input.connectorId}" does not declare a provider action for "${input.action}".`,
  );
}
