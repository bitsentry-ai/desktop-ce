// @vitest-environment jsdom

import React from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it } from "vitest";
import { RunbookAuthoringProposalCards } from "@bitsentry-ce/components/investigation/Incidents";
import { BitsentryServicesProvider } from "@bitsentry-ce/components/services/context";
import type { ChatMessage } from "@bitsentry-ce/components/chat/types";
import type {
  AgentServicePort,
  RunbookAuthoringProposalReview,
} from "@bitsentry-ce/components/services/contracts";
import { createAgentServicePort } from "../helpers/createAgentServicePort";
import { spyOnTranslation } from "../helpers/spyOnTranslation";

const translations = new Map<string, string>(Object.entries({
  "common.incidents.approve": "Approve",
  "common.incidents.deny": "Deny",
  "common.incidents.suggest": "Suggest",
  "common.incidents.newRunbookProposal": "New runbook proposal",
  "common.incidents.statusApproved": "Approved",
  "common.incidents.statusPendingApproval": "Pending approval",
  "common.incidents.savedAs": "Saved as {{title}}",
} satisfies Record<string, string>));

spyOnTranslation((key, options) =>
  (translations.get(key) ?? key).replace(/\{\{(\w+)\}\}/g, (_, name: string) =>
    String(options?.[name] ?? ""),
  ),
);

afterEach(() => {
  cleanup();
});

function makeProposal(
  overrides: Partial<RunbookAuthoringProposalReview> = {},
): RunbookAuthoringProposalReview {
  return {
    status: "pending_approval",
    approvalRequired: true,
    saved: false,
    proposalId: "proposal-1",
    artifactId: "artifact-1",
    artifactVersion: 1,
    isLatest: true,
    kind: "create_new_runbook",
    incidentThreadId: "incident-1",
    proposedRunbook: {
      id: "runbook-1",
      title: "Check service status",
      description: "Collect service health.",
      revisionNumber: 1,
      actionCount: 1,
      actions: [{ id: "step-1", type: "shell", title: "Check status" }],
    },
    supportsOperationApproval: false,
    validation: { valid: true, errors: [], warnings: [] },
    operationDiffs: [
      {
        operationId: "create-runbook",
        type: "create_runbook",
        rationale: "Create the requested runbook.",
        riskLabels: ["shell"],
        before: null,
        after: {},
      },
    ],
    nextStep: "Review the proposal.",
    ...overrides,
  };
}

function messageFor(proposal: RunbookAuthoringProposalReview): ChatMessage {
  return {
    kind: "agent",
    iterations: [],
    activeIterationId: null,
    toolCalls: [
      {
        toolCallId: "tool-call-1",
        toolName: "propose_runbook_create",
        state: "done",
        output: JSON.stringify(proposal),
      },
    ],
    finalText: null,
    status: "done",
  };
}

function renderCards(agent: AgentServicePort) {
  return render(
    <QueryClientProvider client={new QueryClient()}>
    <RunbookAuthoringProposalCards
      agent={agent}
      incidentId="incident-1"
      sessionId="session-1"
      message={messageFor(makeProposal())}
      onRevisionRequested={() => undefined}
    />
    </QueryClientProvider>,
  );
}

describe("RunbookAuthoringProposalCards permissions", () => {
  const writeReason = "Your role cannot create, change or delete runbooks.";
  const proposeReason = "Your role cannot ask the assistant to draft runbooks.";

  function renderAs(permissions: Parameters<typeof BitsentryServicesProvider>[0]["permissions"]) {
    render(
      <QueryClientProvider client={new QueryClient()}>
      <BitsentryServicesProvider services={{} as never} permissions={permissions}>
        <RunbookAuthoringProposalCards
          agent={createAgentServicePort()}
          incidentId="incident-1"
          sessionId="session-1"
          message={messageFor(makeProposal())}
          onRevisionRequested={() => undefined}
        />
      </BitsentryServicesProvider>
      </QueryClientProvider>,
    );
  }

  it("lets a member who may propose but not write revise or deny, but not approve", async () => {
    renderAs({ canOperate: true, canWriteRunbooks: false, writeRunbooksTitle: writeReason, canProposeRunbooks: true });
    const approve = await screen.findByRole("button", { name: "Approve" });
    expect(approve).toHaveProperty("disabled", true);
    expect(approve.getAttribute("title")).toBe(writeReason);
    expect(screen.getByRole("button", { name: "Deny" })).toHaveProperty("disabled", false);
  });

  it("leaves every decision disabled, with the reason, for a member who may not propose", async () => {
    renderAs({
      canOperate: true,
      canWriteRunbooks: false,
      writeRunbooksTitle: writeReason,
      canProposeRunbooks: false,
      proposeRunbooksTitle: proposeReason,
    });
    expect(await screen.findByRole("button", { name: "Approve" })).toHaveProperty("disabled", true);
    const deny = screen.getByRole("button", { name: "Deny" });
    expect(deny).toHaveProperty("disabled", true);
    expect(deny.getAttribute("title")).toBe(proposeReason);
    expect(screen.getByRole("button", { name: "Suggest" })).toHaveProperty("disabled", true);
  });
});

describe("RunbookAuthoringProposalCards", () => {
  it("renders the live approved status over a pending tool-call snapshot", async () => {
    const approved = makeProposal({ status: "approved", saved: true });
    renderCards(createAgentServicePort({ listRunbookAuthoringProposals: async () => [approved] }));

    expect(await screen.findByText("Approved")).toBeTruthy();
    expect(screen.getByText("Saved as Check service status")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
  });

  it("reconciles an already-decided approval instead of surfacing the stale pending error", async () => {
    let stored = makeProposal();
    renderCards(createAgentServicePort({
      listRunbookAuthoringProposals: async () => [stored],
      approveRunbookAuthoringProposal: async () => {
        stored = makeProposal({ status: "approved", saved: true });
        throw new Error("Only pending runbook authoring proposals can be approved.");
      },
    }));

    expect(await screen.findByRole("button", { name: "Approve" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));

    expect(await screen.findByText("Approved")).toBeTruthy();
    await waitFor(() => {
      expect(screen.queryByText("Only pending runbook authoring proposals can be approved.")).toBeNull();
    });
  });
});
