import type { RunbooksServicePort } from "@bitsentry-ce/components/services/contracts";

function unusedRunbookPortMethod(method: string): () => Promise<never> {
  return () => Promise.reject(new Error(`Unexpected runbook service call: ${method}`));
}

export function createRunbookServices(
  overrides: Partial<RunbooksServicePort> = {},
): RunbooksServicePort {
  return {
    list: unusedRunbookPortMethod("list"),
    get: unusedRunbookPortMethod("get"),
    create: unusedRunbookPortMethod("create"),
    updateMetadata: unusedRunbookPortMethod("updateMetadata"),
    updateActions: unusedRunbookPortMethod("updateActions"),
    saveAction: unusedRunbookPortMethod("saveAction"),
    deleteAction: unusedRunbookPortMethod("deleteAction"),
    reorderActions: unusedRunbookPortMethod("reorderActions"),
    delete: unusedRunbookPortMethod("delete"),
    exportContext: unusedRunbookPortMethod("exportContext"),
    exportRunbooks: unusedRunbookPortMethod("exportRunbooks"),
    importRunbooks: unusedRunbookPortMethod("importRunbooks"),
    listTelemetryNeeds: unusedRunbookPortMethod("listTelemetryNeeds"),
    execute: unusedRunbookPortMethod("execute"),
    continueDiagnosis: unusedRunbookPortMethod("continueDiagnosis"),
    getExecution: async () => null,
    listExecutions: unusedRunbookPortMethod("listExecutions"),
    listTelemetryActivity: unusedRunbookPortMethod("listTelemetryActivity"),
    getLinkedTelemetryExecution: unusedRunbookPortMethod("getLinkedTelemetryExecution"),
    cancelExecution: unusedRunbookPortMethod("cancelExecution"),
    onExecutionEvent: () => () => {},
    onChanged: () => () => {},
    ...overrides,
  };
}
