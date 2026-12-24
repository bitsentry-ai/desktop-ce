// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import RunbookProposalArtifact, { RunbookProposalListItem } from "@bitsentry-ce/components/investigation/RunbookProposalArtifact";
import { AttentionRow } from "@bitsentry-ce/components/investigation/IntegrationArtifactCards";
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

spyOnTranslation((key, options) => (typeof options?.title === "string" ? `${key} ${options.title}` : key));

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
        <AttentionRow icon="span" title={proposal.proposedRunbook.title} subtitle="" actionLabel="review" onAction={() => undefined} />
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

    expect(screen.getAllByText("Restart \uFFFDtsoh tset")).toHaveLength(3);
    fireEvent.click(screen.getByRole("button", { name: "common.incidentArtifactsRail.proposal.approve" }));
    expect(await screen.findByText("Not\uFFFD saved")).toBeTruthy();
    expect(approveRunbookAuthoringProposal).toHaveBeenCalledWith(
      expect.objectContaining({ proposalId: "proposal\u200B-1", approvedOperationIds: ["operation\u200B-1"] }),
    );
    expectMarked(["Only\uFFFD restarts nginx", "Stop\uFFFD nginx", "Bad\uFFFD step", "Check\uFFFD this", "Safe\uFFFD change", "Old\uFFFD title", "systemctl stop\uFFFD nginx"]);
  });
});
