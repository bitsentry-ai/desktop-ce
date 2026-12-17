// i18n-ignore-file -- scripted demo content for product tour preview
import type { ReactNode } from "react";
import { useFormatters } from "@bitsentry-ce/i18n";
import Navbar from "../../layout/Navbar";
import TopBar from "../../layout/TopBar";
import type { RunbookExecutionRecord } from "../../services/contracts";
import { ResultsView } from "../../runbook/results/ResultsView";
import type { ResultsRunSummary } from "../../runbook/results/results-run-summary";

const DEMO_RUN_ID = "__tour_demo__res-1";

const DEMO_EXECUTION: RunbookExecutionRecord = {
  executionId: DEMO_RUN_ID,
  runbookId: "__tour_demo__runbook-1",
  runbookTitle: "Investigate suspicious egress from db-prod-03",
  status: "completed",
  startedAt: "2026-01-01T09:00:00.000Z",
  completedAt: "2026-01-01T09:00:42.000Z",
  parameterValues: { host: "db-prod-03" },
  steps: [
    {
      actionId: "step-1",
      order: 0,
      type: "shell",
      title: "Capture active HTTPS sessions",
      status: "completed",
      output:
        'ESTAB 0 0 10.0.2.15:52412 198.51.100.44:443 users:(("vector",pid=812,fd=18))',
    },
    {
      actionId: "step-2",
      order: 1,
      type: "http",
      title: "Fetch asset inventory metadata",
      status: "completed",
      output:
        '{"asset":"db-prod-03","owner":"platform-observability","environment":"prod"}',
    },
    {
      actionId: "step-3",
      order: 2,
      type: "llm",
      title: "Summarize the findings",
      status: "completed",
      output:
        "The traffic came from `vector-agent`, not the database itself. A recent observability config change pointed the shipper at an external collector. Restore the internal sink, then confirm egress to the external hostname is blocked.",
    },
  ],
};

const DEMO_RUN: ResultsRunSummary = {
  runId: DEMO_RUN_ID,
  executionId: DEMO_EXECUTION.executionId,
  runbookId: DEMO_EXECUTION.runbookId,
  runbookTitle: DEMO_EXECUTION.runbookTitle,
  status: DEMO_EXECUTION.status,
  startedAt: DEMO_EXECUTION.startedAt,
  completedAt: DEMO_EXECUTION.completedAt,
  stepCount: DEMO_EXECUTION.steps.length,
  completedStepCount: DEMO_EXECUTION.steps.length,
};

function TourResultsShell({ children }: { children: ReactNode }) {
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

function ignore() {
  return undefined;
}

/** The Results page as the guided tour shows it: the shared Results view with one finished demo run, no stored data. */
export default function TourResultsPreview() {
  const { dateTime } = useFormatters();

  return (
    <ResultsView
      Shell={TourResultsShell}
      activeRunId={DEMO_RUN_ID}
      runbookFilter={null}
      showHistory={false}
      list={{ runs: [DEMO_RUN], isLoading: false, error: null, onRetry: ignore }}
      execution={{
        record: DEMO_EXECUTION,
        summary: DEMO_RUN,
        isLoading: false,
        error: null,
        onRetry: async () => {
          await Promise.resolve();
        },
      }}
      cancel={{ pending: false, onCancel: ignore }}
      formatDateTime={(iso) => dateTime(iso)}
      onOpenRun={ignore}
      onOpenHistory={ignore}
      onOpenRunbook={ignore}
      onOpenRunbooks={ignore}
    />
  );
}
