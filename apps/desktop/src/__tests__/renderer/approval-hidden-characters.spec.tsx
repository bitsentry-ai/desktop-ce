// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import RunbookProposalArtifact, { RunbookProposalListItem } from "@bitsentry-ce/components/investigation/RunbookProposalArtifact";
import { AttentionRow, DeliveryItemCard } from "@bitsentry-ce/components/investigation/IntegrationArtifactCards";
import { IntegrationDeliveriesView, type IntegrationDelivery } from "@bitsentry-ce/components/investigation/IntegrationDeliveriesView";
import { KnowledgeExecutionPanel } from "@bitsentry-ce/components/investigation/KnowledgeExecutionPanel";
import { RunbookRunApproval } from "@bitsentry-ce/components/investigation/incidents/RunbookRunApproval";
import { BitsentryServicesProvider } from "@bitsentry-ce/components/services/context";
import type {
  AgentServicePort,
  RunbookAuthoringProposalReview,
  RunbookRecord,
  RunbooksServicePort,
} from "@bitsentry-ce/components/services/contracts";
import { createAgentServicePort } from "../helpers/createAgentServicePort";
import { createRunbookServices } from "../helpers/createRunbookServices";
import { spyOnTranslation } from "../helpers/spyOnTranslation";

spyOnTranslation((key, options) => [key, ...Object.values(options ?? {}).filter((value) => typeof value === "string")].join(" "));

function show(ui: ReactNode, agent: AgentServicePort, runbooks: Partial<RunbooksServicePort> = {}) {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <BitsentryServicesProvider services={{ runbooks: createRunbookServices(runbooks), agent }}>{ui}</BitsentryServicesProvider>
    </QueryClientProvider>,
  );
}

function expectMarked(texts: string[]) {
  for (const text of texts) expect(screen.getAllByText(text).length).toBeGreaterThan(0);
  for (const hidden of ["\u200B", "\u202E"]) expect(document.body.innerHTML).not.toContain(hidden);
}

afterEach(cleanup);

describe("hidden characters on approval screens", () => {
  it("marks them in a run request and approves the stored request", async () => {
    const decideRunbookRun = vi.fn(() => Promise.resolve());
    const onDecided = vi.fn();
    const runbook: RunbookRecord = {
      id: "runbook-1",
      title: "Restart \u202Etsoh tset",
      description: "",
      revisionNumber: 3,
      createdAt: "2026-12-01T10:00:00.000Z",
      updatedAt: "2026-12-01T10:00:00.000Z",
      actions: [{ id: "a", type: "shell", title: "Stop\u200B nginx", command: "systemctl stop\u202E nginx" }],
    };
    const output = JSON.stringify({
      status: "waiting_for_approval",
      approvalId: "approval\u200B-1",
      runbookId: runbook.id,
      runbookTitle: runbook.title,
      revisionNumber: 3,
      parameterValues: { "ho\u200Bst": "web\u202E-01", "ho\u202Est": "web-02" },
    });
    show(
      <RunbookRunApproval
        message={{
          kind: "agent",
          iterations: [],
          activeIterationId: null,
          toolCalls: [{ toolCallId: "call-1", toolName: "execute_runbook", state: "done", output }],
          finalText: null,
          status: "done",
        }}
        onDecided={onDecided}
      />,
      createAgentServicePort({ decideRunbookRun }),
      { get: () => Promise.resolve(runbook) },
    );

    expect(await screen.findByText("systemctl stop\uFFFD nginx")).toBeTruthy();
    expectMarked(["incidents.runApproval.title Restart \uFFFDtsoh tset", "Stop\uFFFD nginx", "ho\uFFFDst = web\uFFFD-01", "ho\uFFFDst\uFFFD = web-02"]);

    fireEvent.click(screen.getByRole("button", { name: "incidents.runApproval.approve" }));
    await waitFor(() => { expect(onDecided).toHaveBeenCalledWith("incidents.runApproval.approvedMessage Restart \uFFFDtsoh tset"); });
    expect(decideRunbookRun).toHaveBeenCalledWith({ approvalId: "approval\u200B-1", approved: true });
  });

  it("marks them in a runbook proposal and approves the stored proposal", async () => {
    const approveRunbookAuthoringProposal = vi.fn(() => Promise.reject(new Error("Not\u202E saved")));
    const proposal: RunbookAuthoringProposalReview = {
      proposalId: "proposal\u200B-1",
      artifactId: "artifact-1",
      artifactVersion: 1,
      isLatest: true,
      status: "pending_approval",
      approvalRequired: true,
      saved: false,
      supportsOperationApproval: true,
      kind: "create_new_runbook",
      proposedRunbook: {
        id: "draft",
        title: "Restart \u202Etsoh tset",
        description: "Only\u200B restarts nginx",
        revisionNumber: 1,
        actionCount: 1,
        actions: [{ id: "a", type: "shell", title: "Stop\u200B nginx" }],
      },
      validation: { valid: true, errors: ["Bad\u202E step"], warnings: ["Check\u200B this"] },
      operationDiffs: [{
        operationId: "operation\u200B-1",
        type: "create_runbook",
        rationale: "Safe\u202E change",
        riskLabels: [],
        before: { title: "Old\u200B title" },
        after: { actions: [{ command: "systemctl stop\u202E nginx" }] },
      }],
      nextStep: "",
    };
    const agent = createAgentServicePort({ approveRunbookAuthoringProposal });
    show(
      <>
        <AttentionRow icon="span" title={proposal.proposedRunbook.title} subtitle={proposal.proposedRunbook.title} actionLabel="review" onAction={() => undefined} />
        <RunbookProposalListItem proposal={proposal} isSelected onSelect={() => undefined} />
        <RunbookProposalArtifact
          agent={agent}
          incidentId="incident-1"
          proposals={[proposal]}
          selectedProposal={proposal}
          onSelect={() => undefined}
          onRefresh={() => Promise.resolve()}
        />
      </>,
      agent,
    );

    expect(screen.getAllByText("Restart \uFFFDtsoh tset")).toHaveLength(4);
    fireEvent.click(screen.getByRole("button", { name: "common.incidentArtifactsRail.proposal.approve" }));
    expect(await screen.findByText("Not\uFFFD saved")).toBeTruthy();
    expect(approveRunbookAuthoringProposal).toHaveBeenCalledWith(
      expect.objectContaining({ proposalId: "proposal\u200B-1", approvedOperationIds: ["operation\u200B-1"] }),
    );
    expectMarked(["Only\uFFFD restarts nginx", "Stop\uFFFD nginx", "Bad\uFFFD step", "Check\uFFFD this", "Safe\uFFFD change", "Old\uFFFD title", "systemctl stop\uFFFD nginx"]);
  });

  it("marks them in ticket deliveries and sends the stored ids", async () => {
    const held: IntegrationDelivery = {
      id: "delivery\u200B-1",
      eventId: "ev\u202Et-1",
      channel: "itop:create",
      state: "held",
      externalId: null,
      updatedAt: "2026-12-01T10:00:00.000Z",
      title: "Disk\u200B full",
      priority: "LOW\u202E",
      decision: {
        outcome: "hold",
        reasons: ["repeat_in_window"],
        policyVersion: "1",
        source: "waz\u200Buh",
        repeatCount: 1,
        previousEventId: "ev\u202Et-0",
        windowMinutes: 60,
      },
      override: { action: "dismissed", reason: "Known\u202E noise", at: "2026-12-01T10:00:00.000Z" },
    };
    const uncertain = { ...held, id: "delivery\u200B-2", state: "uncertain", externalId: "R-0\u202E42" };
    const finished = { ...held, state: "succeeded", externalId: "R-0\u200B43" };
    const service = {
      list: () => Promise.resolve([]),
      retry: () => Promise.resolve(),
      reconcile: vi.fn(() => Promise.resolve()),
      authorize: vi.fn(() => Promise.reject(new Error("Not\u202E created"))),
      dismiss: () => Promise.resolve(),
    };
    const shared = { threadId: "thread-1", disabled: false, service, onRefresh: () => Promise.resolve() };
    show(
      <>
        <IntegrationDeliveriesView {...shared} rows={[held, uncertain]} failed={false} />
        <DeliveryItemCard {...shared} row={finished} open onToggle={() => undefined} />
      </>,
      createAgentServicePort({}),
    );

    fireEvent.change(screen.getByRole("textbox"), { target: { value: "A real new ticket" } });
    fireEvent.click(screen.getByRole("button", { name: "incidents.deliveries.authorize" }));
    expect(await screen.findByText("Not\uFFFD created")).toBeTruthy();
    expect(service.authorize).toHaveBeenCalledWith("thread-1", "delivery\u200B-1", "A real new ticket");
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: "incidents.deliveries.reconcile" }));
    await waitFor(() => { expect(service.reconcile).toHaveBeenCalledWith("thread-1", "delivery\u200B-2", "R-0\u202E42", true); });
    expectMarked([
      "Disk\uFFFD full",
      "ev\uFFFDt-1",
      "incidents.deliveries.reason.repeat_in_window LOW\uFFFD waz\uFFFDuh ev\uFFFDt-0",
      "incidents.deliveries.override.dismissed Known\uFFFD noise",
      "incidents.deliveries.providerId R-0\uFFFD42",
      "incidents.deliveries.providerId R-0\uFFFD43",
    ]);
  });

  it("marks them in the runbook chooser and the result, and runs the stored runbook", async () => {
    const runbook: RunbookRecord = {
      id: "runbook\u200B-1",
      title: "Restart \u202Etsoh tset",
      description: "",
      revisionNumber: 3,
      createdAt: "2026-12-01T10:00:00.000Z",
      updatedAt: "2026-12-01T10:00:00.000Z",
      actions: [{ id: "a", type: "shell", title: "Stop nginx", command: "systemctl stop nginx" }],
    };
    const execute = vi.fn(() => Promise.resolve({ executionId: "execution-1", resultId: "result-1" }))
      .mockRejectedValueOnce(Object.assign(new Error("Not\u202E allowed"), { data: { code: "FORBIDDEN" } }));
    show(<KnowledgeExecutionPanel threadId="thread-1" disabled={false} />, createAgentServicePort({}), {
      list: () => Promise.resolve([runbook]),
      execute,
      getExecution: () => Promise.resolve({
        executionId: "execution-1",
        runbookId: runbook.id,
        runbookTitle: "Result \u202Etsoh tset",
        status: "completed",
        startedAt: "2026-12-01T10:00:00.000Z",
        source: "manual",
        steps: [{ actionId: "a", order: 1, type: "shell", title: "Stop\u200B nginx", status: "failed", output: "is\u202E down", error: "exit\u200B 1" }],
      }),
    });

    fireEvent.click(await screen.findByRole("button", { name: /picker.placeholder/ }));
    fireEvent.click(await screen.findByRole("option", { name: /Restart \uFFFDtsoh tset/ }));
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: "incidents.knowledge.execute" }));
    expect(await screen.findByText("Not\uFFFD allowed")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "incidents.knowledge.execute" }));
    expect(await screen.findByText("Result \uFFFDtsoh tset")).toBeTruthy();
    expect(execute).toHaveBeenCalledWith(expect.objectContaining({ runbookId: "runbook\u200B-1" }));
    expectMarked(["Restart \uFFFDtsoh tset"]);
    expect(screen.getByText(/is\uFFFD down/).textContent).toBe("Stop\uFFFD nginx\nis\uFFFD down\n\nStop\uFFFD nginx\nexit\uFFFD 1");
  });
});
