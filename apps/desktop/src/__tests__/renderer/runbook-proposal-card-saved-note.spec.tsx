// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it } from "vitest";
import { spyOnEnglishTranslation } from "../helpers/spyOnEnglishTranslation";

spyOnEnglishTranslation();

import { RunbookAuthoringProposalCards } from "@bitsentry-ce/components/investigation/incidents/RunbookAuthoringProposalCards";
import RunbookProposalArtifact, { RunbookProposalListItem } from "@bitsentry-ce/components/investigation/RunbookProposalArtifact";
import type { ChatMessage } from "@bitsentry-ce/components/chat/types";
import type { RunbookAuthoringProposalReview } from "@bitsentry-ce/components/services/contracts";
import { createAgentServicePort } from "../helpers/createAgentServicePort";

const DRAFT_NOTE = /Saved as a draft\. These steps run only after/;
const READY_NOTE = "Ready to run. Every step only reads, so it did not need review.";

function approvedProposal(
  overrides: Partial<RunbookAuthoringProposalReview> = {},
): RunbookAuthoringProposalReview {
  return {
    proposalId: "proposal-1", artifactId: "artifact-1", artifactVersion: 1, isLatest: true, status: "approved", approvalRequired: true, saved: true,
    supportsOperationApproval: false, kind: "create_new_runbook", incidentThreadId: "incident-1",
    proposedRunbook: { id: "runbook-1", title: "Check disk on db-1", description: "", revisionNumber: 1, actionCount: 1, actions: [{ id: "df", type: "shell", title: "Disk usage" }] },
    validation: { valid: true, errors: [], warnings: [] },
    operationDiffs: [{ operationId: "create-runbook", type: "create_runbook", rationale: "Create the runbook.", riskLabels: [], before: null, after: {} }],
    nextStep: "Run it.",
    ...overrides,
  };
}

function messageWith(proposal: RunbookAuthoringProposalReview): ChatMessage {
  return {
    id: "m1", kind: "agent", iterations: [], activeIterationId: null, finalText: null, status: "done",
    toolCalls: [{ toolCallId: "tc1", toolName: "propose_runbook_create", state: "done", output: JSON.stringify(proposal) }],
  };
}

function renderCard(proposal: RunbookAuthoringProposalReview) {
  const agent = createAgentServicePort({ listRunbookAuthoringProposals: async () => [proposal] });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RunbookAuthoringProposalCards agent={agent} incidentId="incident-1" sessionId="session-1" message={messageWith(proposal)} onRevisionRequested={() => undefined} />
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
});

describe("approved runbook proposal card", () => {
  it("says a proposal saved as a draft waits for review before it can run", async () => {
    renderCard(approvedProposal({ savedAs: "draft" }));
    expect(await screen.findByText(DRAFT_NOTE)).toBeTruthy();
    expect(screen.queryByText(READY_NOTE)).toBeNull();
  });

  it("says a proposal whose steps only read is ready to run", async () => {
    renderCard(approvedProposal({ savedAs: "runnable" }));
    expect(await screen.findByText(READY_NOTE)).toBeTruthy();
    expect(screen.queryByText(DRAFT_NOTE)).toBeNull();
  });

  it("says nothing about review when the app does not report it, as on Desktop where a saved runbook runs at once", async () => {
    renderCard(approvedProposal());
    await screen.findByText("Check disk on db-1");
    expect(screen.queryByText(DRAFT_NOTE)).toBeNull();
    expect(screen.queryByText(READY_NOTE)).toBeNull();
  });

  it("says nothing before the proposal is saved", async () => {
    renderCard(approvedProposal({ status: "pending_approval", saved: false, savedAs: "draft" }));
    await screen.findByText("Check disk on db-1");
    expect(screen.queryByText(DRAFT_NOTE)).toBeNull();
  });
});

function renderDrawerListItem(proposal: RunbookAuthoringProposalReview) {
  render(<RunbookProposalListItem proposal={proposal} isSelected={false} onSelect={() => undefined} />);
}

function renderDrawerArtifact(proposal: RunbookAuthoringProposalReview) {
  render(
    <RunbookProposalArtifact
      agent={createAgentServicePort()}
      incidentId="incident-1"
      sessionId="session-1"
      proposals={[proposal]}
      selectedProposal={proposal}
      onSelect={() => undefined}
      onRefresh={async () => undefined}
    />,
  );
}

describe("approved runbook proposal in the artifacts drawer", () => {
  it("says on the list card that a proposal saved as a draft waits for review", () => {
    renderDrawerListItem(approvedProposal({ savedAs: "draft" }));
    expect(screen.getByText(DRAFT_NOTE)).toBeTruthy();
    expect(screen.queryByText(READY_NOTE)).toBeNull();
  });

  it("says on the list card that a proposal whose steps only read is ready to run", () => {
    renderDrawerListItem(approvedProposal({ savedAs: "runnable" }));
    expect(screen.getByText(READY_NOTE)).toBeTruthy();
    expect(screen.queryByText(DRAFT_NOTE)).toBeNull();
  });

  it("says in the open artifact that a proposal is ready to run", () => {
    renderDrawerArtifact(approvedProposal({ savedAs: "runnable" }));
    expect(screen.getByText(READY_NOTE)).toBeTruthy();
  });

  it("says in the open artifact that a proposal saved as a draft waits for review", () => {
    renderDrawerArtifact(approvedProposal({ savedAs: "draft" }));
    expect(screen.getByText(DRAFT_NOTE)).toBeTruthy();
  });

  it("says nothing in the drawer when the app does not report it or the proposal is not saved", () => {
    renderDrawerListItem(approvedProposal());
    renderDrawerArtifact(approvedProposal({ status: "pending_approval", saved: false, savedAs: "draft" }));
    expect(screen.queryByText(DRAFT_NOTE)).toBeNull();
    expect(screen.queryByText(READY_NOTE)).toBeNull();
  });
});
