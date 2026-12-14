import type { JsonInputObject } from '../../json.types'
import { useState } from "react";

import {
  collectRuntimeParameters,
  compactRuntimeParameterValues,
  initialRuntimeParameterValues,
  isRuntimeParameterMissing,
} from "./editorStateHelpers";
import { persistRunningRunResult } from "./storageHelpers";
import type { TranslationFn } from "./types";
import type { DesktopRpcChannel } from "@bitsentry-ce/core/features/desktop/desktop-ipc-contract";
import type {
  RunbookContextV1,
  RunbookRecord,
} from "../../services/contracts";

type DesktopIpcInvoke = <T>(
  channel: DesktopRpcChannel,
  payload?: unknown,
) => Promise<T>;

type CaptureDesktopAnalyticsEvent = (
  event: string,
  properties?: JsonInputObject,
) => void;

type UseRunbookExecutionFlowOptions = {
  editingRunbook: RunbookRecord | null;
  ipcInvoke: DesktopIpcInvoke;
  captureDesktopAnalyticsEvent: CaptureDesktopAnalyticsEvent;
  summarizeRunbookForTelemetry: (runbook: RunbookRecord) => JsonInputObject;
  navigateToResult: (resultId: string) => void;
  t: TranslationFn;
};

export function useRunbookExecutionFlow({
  editingRunbook,
  ipcInvoke,
  captureDesktopAnalyticsEvent,
  summarizeRunbookForTelemetry,
  navigateToResult,
  t,
}: UseRunbookExecutionFlowOptions) {
  const [runDialogOpen, setRunDialogOpen] = useState(false);
  const [runtimeParameterValues, setRuntimeParameterValues] = useState<
    Record<string, string>
  >({});
  const [visibleSecureParameters, setVisibleSecureParameters] = useState<
    Set<string>
  >(() => new Set());

  const runtimeParameters = collectRuntimeParameters(editingRunbook, t);

  const missingRuntimeRequiredParameters = runtimeParameters.filter(
    (parameter) => isRuntimeParameterMissing(parameter, runtimeParameterValues),
  );

  const launchRunbook = async (parameterValues?: Record<string, string>) => {
    if (editingRunbook === null || editingRunbook.actions.length === 0) {
      return;
    }

    try {
      const context = await ipcInvoke<RunbookContextV1>(
        "runbooks:exportContext",
        {
          id: editingRunbook.id,
        },
      );
      const execution = await ipcInvoke<{
        executionId: string;
        resultId: string;
        execution?: {
          status?: string;
          startedAt?: string;
          completedAt?: string;
        };
      }>("runbooks:execute", {
        runbookId: editingRunbook.id,
        parameterValues,
        triggerContext: {
          entrypoint: "runbooks",
        },
      });

      persistRunningRunResult({
        executionId: execution.executionId,
        resultId: execution.resultId,
        runbook: editingRunbook,
        context,
        execution: execution.execution,
      });

      navigateToResult(execution.resultId);
    } catch (error) {
      console.error("Failed to launch runbook result:", error);
    }
  };

  const handleRun = () => {
    if (editingRunbook === null || editingRunbook.actions.length === 0) return;

    const parameters = collectRuntimeParameters(editingRunbook, t);
    captureDesktopAnalyticsEvent("desktop_runbook_run_dialog_opened", {
      ...summarizeRunbookForTelemetry(editingRunbook),
      runtime_parameter_count: parameters.length,
    });
    if (parameters.length === 0) {
      void launchRunbook();
      return;
    }

    setRuntimeParameterValues(initialRuntimeParameterValues(parameters));
    setVisibleSecureParameters(new Set());
    setRunDialogOpen(true);
  };

  const handleSubmitRun = () => {
    if (missingRuntimeRequiredParameters.length > 0) {
      return;
    }

    const parameterValues = compactRuntimeParameterValues(
      runtimeParameterValues,
    );
    setRunDialogOpen(false);
    setRuntimeParameterValues({});
    setVisibleSecureParameters(new Set());
    void launchRunbook(parameterValues);
  };

  const handleRuntimeParameterValueChange = (key: string, value: string) => {
    setRuntimeParameterValues((current) => ({
      ...current,
      [key]: value,
    }));
  };

  const handleToggleSecureParameterVisibility = (key: string) => {
    setVisibleSecureParameters((current) => {
      const next = new Set(current);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
  };

  const handleCancelRunDialog = () => {
    if (editingRunbook !== null) {
      captureDesktopAnalyticsEvent("desktop_runbook_run_dialog_cancelled", {
        ...summarizeRunbookForTelemetry(editingRunbook),
        runtime_parameter_count: runtimeParameters.length,
      });
    }
    setRunDialogOpen(false);
  };

  return {
    runDialogOpen,
    runtimeParameters,
    runtimeParameterValues,
    visibleSecureParameters,
    missingRuntimeRequiredParameters,
    handleRun,
    handleSubmitRun,
    handleRuntimeParameterValueChange,
    handleToggleSecureParameterVisibility,
    handleCancelRunDialog,
  };
}
