import { useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { useNavigate, useSearchParams } from "react-router-dom";
import { AlertCircle } from "lucide-react";
import { useFormatters, useTranslation } from "@bitsentry-ce/i18n";
import Navbar from "../layout/Navbar";
import TopBar from "../layout/TopBar";
import { markHiddenCharacters } from "../lib/mark-hidden-characters";
import { CE_QUERY_KEY_PREFIX } from "../services/ceQueryKeyPrefix";
import { useActionPermissions } from "../services/context";
import { useRunbooksService } from "../services/hooks";
import { useRunbookResultHistory } from "./executionEvents";
import { ResultsView } from "./results/ResultsView";
import { toResultsRunSummary } from "./toResultsRunSummary";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isUuid(value: string | undefined): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

function DesktopResultsShell({ children }: { children: ReactNode }) {
  return (
    <div className="flex h-screen overflow-hidden">
      <Navbar />
      <div className="flex flex-1 flex-col overflow-hidden">
        <TopBar />
        {children}
      </div>
    </div>
  );
}

function CancelError({ message }: { message: string | null }) {
  if (message === null) return null;

  return (
    <div
      className="flex items-center gap-2 border-b border-destructive/30 bg-destructive/10 px-4 py-2 text-xs text-destructive"
      role="alert"
    >
      <AlertCircle size={13} />
      <span>{markHiddenCharacters(message)}</span>
    </div>
  );
}

/** Desktop's Results page: the shared view fed from this machine's result history and the local runbook executor. */
export default function ResultsPage() {
  const [searchParams] = useSearchParams();
  const activeId = searchParams.get("id");
  return <DesktopResults key={activeId ?? ""} activeId={activeId} />;
}

function DesktopResults({ activeId }: { activeId: string | null }) {
  const { t } = useTranslation();
  const runbooks = useRunbooksService();
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const { dateTime } = useFormatters();
  const { results, traceMap } = useRunbookResultHistory();
  const { canOperate, operatorTitle } = useActionPermissions();
  const [cancelPending, setCancelPending] = useState(false);
  const [cancelError, setCancelError] = useState<string | null>(null);

  const activeResult = results.find((result) => result.id === activeId) ?? null;
  const activeExecutionId = activeResult?.executionId;
  const executionQuery = useQuery({
    queryKey: [CE_QUERY_KEY_PREFIX, "rail-runbook-execution", activeExecutionId],
    enabled: isUuid(activeExecutionId),
    queryFn: () => {
      if (!isUuid(activeExecutionId)) return Promise.resolve(null);
      return runbooks.getExecution(activeExecutionId);
    },
    networkMode: "always",
    retry: false,
    refetchOnWindowFocus: false,
  });
  const tracedExecution =
    activeId === null ? null : (traceMap[activeId]?.execution ?? null);
  const activeExecution = tracedExecution ?? executionQuery.data ?? null;
  let executionError: Error | null = null;
  if (executionQuery.isError && activeExecution === null) {
    executionError = executionQuery.error;
  }

  const handleCancel = async () => {
    if (cancelPending) return;
    if (!isUuid(activeExecutionId)) {
      setCancelError(t("runbooks.results.cancelNoExecutionId"));
      return;
    }

    setCancelError(null);
    setCancelPending(true);
    const cancelExecution = async () => {
      await runbooks.cancelExecution(activeExecutionId);
    };
    await cancelExecution()
      .catch((error: unknown) => {
        let message = t("runbooks.results.cancelFailed");
        if (error instanceof Error) message = error.message;
        setCancelError(message);
      })
      .finally(() => {
        setCancelPending(false);
      });
  };

  return (
    <ResultsView
      Shell={DesktopResultsShell}
      activeRunId={activeId}
      runbookFilter={searchParams.get("runbook")}
      showHistory={searchParams.get("view") === "history"}
      list={{
        runs: results.map((result) => {
          let execution = traceMap[result.id]?.execution ?? null;
          if (result.id === activeId) execution = activeExecution;
          return toResultsRunSummary(result, execution);
        }),
        isLoading: false,
        error: null,
        onRetry: () => undefined,
      }}
      execution={{
        record: activeExecution,
        summary: null,
        isLoading: executionQuery.isFetching,
        error: executionError,
        onRetry: async () => {
          await executionQuery.refetch();
        },
      }}
      cancel={{
        pending: cancelPending,
        onCancel: () => {
          void handleCancel();
        },
        disabledReason: canOperate ? undefined : (operatorTitle ?? ""),
      }}
      formatDateTime={(iso) => dateTime(iso)}
      alerts={<CancelError message={cancelError} />}
      onOpenRun={(runId) => {
        void navigate(`/results?id=${runId}`);
      }}
      onOpenHistory={() => {
        void navigate("/results?view=history");
      }}
      onOpenRunbook={(runbookId) => {
        void navigate(`/runbooks?id=${runbookId}`);
      }}
      onOpenRunbooks={() => {
        void navigate("/runbooks");
      }}
    />
  );
}
