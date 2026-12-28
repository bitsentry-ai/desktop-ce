import { render } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import ResultsPage from "@bitsentry-ce/components/runbook/ResultsPage";
import { installRunbookExecutionEvents } from "@bitsentry-ce/components/runbook/executionEvents";
import { BitsentryServicesProvider } from "@bitsentry-ce/components/services/context";
import type { RunbooksServicePort } from "@bitsentry-ce/components/services/contracts";
import { createRunbookServices } from "./createRunbookServices";

export function openResults(entry: string, overrides: Partial<RunbooksServicePort> = {}) {
  const runbooks = createRunbookServices({
    onExecutionEvent: () => () => undefined,
    ...overrides,
  });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const stop = installRunbookExecutionEvents(runbooks, queryClient);
  render(
    <QueryClientProvider client={queryClient}>
      <BitsentryServicesProvider services={{ runbooks }}>
        <MemoryRouter initialEntries={[entry]}>
          <ResultsPage />
        </MemoryRouter>
      </BitsentryServicesProvider>
    </QueryClientProvider>,
  );
  return stop;
}
