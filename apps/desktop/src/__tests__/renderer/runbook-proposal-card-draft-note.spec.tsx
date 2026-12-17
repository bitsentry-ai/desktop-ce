// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it } from "vitest";
import { spyOnEnglishTranslation } from "../helpers/spyOnEnglishTranslation";

spyOnEnglishTranslation();

import { RunbookAuthoringProposalCards } from "@bitsentry-ce/components/investigation/incidents/RunbookAuthoringProposalCards";
import type { ChatMessage } from "@bitsentry-ce/components/chat/types";
import type { RunbookAuthoringProposalReview } from "@bitsentry-ce/components/services/contracts";
import { createAgentServicePort } from "../helpers/createAgentServicePort";

const DRAFT_NOTE = /Saved as a draft\. These steps run only after/;

function approvedProposal(saved: boolean): RunbookAuthoringProposalReview {
  return {
    proposalId: "proposal-1", artifactId: "artifact-1", artifactVersion: 1, isLatest: true, status: "approved", approvalRequired: true, saved,
    supportsOperationApproval: false, kind: "create_new_runbook", incidentThreadId: "incident-1",
    proposedRunbook: { id: "runbook-1", title: "Check disk on db-1", description: "", revisionNumber: 1, actionCount: 1, actions: [{ id: "df", type: "shell", title: "Disk usage" }] },
    validation: { valid: true, errors: [], warnings: [] },
    operationDiffs: [{ operationId: "create-runbook", type: "create_runbook", rationale: "Create the runbook.", riskLabels: [], before: null, after: {} }],
    nextStep: "Run it.",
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
  Reflect.deleteProperty(window, "bitsentry");
});

describe("approved runbook proposal card", () => {
  it("says a saved proposal is a draft that needs review in the Dashboard, where saved runbooks need an approved revision to run", async () => {
    renderCard(approvedProposal(true));
    expect(await screen.findByText(DRAFT_NOTE)).toBeTruthy();
  });

  it("says nothing about review on Desktop, where a saved runbook can run at once", async () => {
    Object.assign(window, { bitsentry: {} });
    renderCard(approvedProposal(true));
    await screen.findByText("Check disk on db-1");
    expect(screen.queryByText(DRAFT_NOTE)).toBeNull();
  });

  it("says nothing about a draft before the proposal is saved", async () => {
    renderCard(approvedProposal(false));
    await screen.findByText("Check disk on db-1");
    expect(screen.queryByText(DRAFT_NOTE)).toBeNull();
  });
});
