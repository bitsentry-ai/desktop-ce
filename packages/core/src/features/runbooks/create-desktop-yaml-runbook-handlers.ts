import {
  createDesktopRunbookHandlerBindings,
} from "./create-desktop-runbook-handler-bindings";
import {
  parseRunbookArtifactFile,
  serializeRunbookArtifactFile,
} from "./desktop-runbook-artifact-file-yaml";
import type {
  DesktopRunbookHandlersDatabase,
  DesktopRunbookImportEdition,
} from "./create-desktop-runbook-handlers";
import type { RunbookGateway } from './runbook.gateway'
import type { DesktopGlobalVariablesService } from "./desktop-global-variables-service";
import type { RunbookExecutionService } from "./desktop-runbook-execution.service";
import type { ErrorSourceCredentialsStore } from "../error-sources/resolve-error-source-credentials";

const runbookHandlerBindings = createDesktopRunbookHandlerBindings({
  parseRunbookArtifactFile,
  serializeRunbookArtifactFile,
});

export function createDesktopYamlRunbookHandlers(
  db: DesktopRunbookHandlersDatabase,
  dependencies: {
    executionService: RunbookExecutionService;
    globalVariablesService: DesktopGlobalVariablesService;
    errorSourceCredentialsStore?: ErrorSourceCredentialsStore;
    onRunbooksChanged?: () => void;
  },
  options?: {
    edition?: DesktopRunbookImportEdition;
    runbookGateway?: RunbookGateway;
  },
) {
  return runbookHandlerBindings.createRunbookHandlers(
    db,
    dependencies,
    options,
    options?.runbookGateway,
  );
}
