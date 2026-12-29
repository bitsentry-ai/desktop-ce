import { describe, expect, it } from "vitest";
import {
  approveRunbookAuthoringProposal,
  createRunbookCreationProposal,
  createRunbookCreationRevisionProposal,
  createRunbookEditProposal,
  rejectRunbookAuthoringProposal,
  requestRunbookAuthoringRevision,
  restoreRunbookAuthoringProposal,
  RunbookProposalValidationError,
} from "../src/features/runbooks";
import { validateRunbook } from "../src/features/runbooks/authoring";
import type { RunbookActionRecord, RunbookRecord } from "../src/features/runbooks/desktop-runbook.types";

function makeBaseRunbook(): RunbookRecord {
  return {
    id: "runbook-existing",
    title: "Investigate API errors",
    description: "Collect baseline evidence for API incidents.",
    revisionNumber: 3,
    createdAt: "2026-07-01T00:00:00.000Z",
    updatedAt: "2026-07-01T00:00:00.000Z",
    actions: [
      {
        id: "action-logs",
        type: "external_source",
        title: "Search error logs",
        query: "level:error service:api",
        sourceId: "source-posthog",
      },
    ],
  };
}

function makeEditProposal() {
  const baseRunbook = makeBaseRunbook();
  const proposal = createRunbookEditProposal({
    id: "proposal-edit",
    incidentThreadId: "incident-1",
    prompt: "Add an OOMKilled pod check before searching API logs.",
    targetRunbook: baseRunbook,
    now: "2026-07-05T00:00:00.000Z",
    operations: [
      {
        id: "op-title",
        type: "update_metadata",
        rationale: "Make the runbook title match the expanded investigation.",
        metadata: { title: "Investigate API errors and pod restarts" },
      },
      {
        id: "op-add-shell",
        type: "add_action",
        rationale: "Check recent pod restarts before querying logs.",
        insertAfterActionId: null,
        action: {
          id: "action-oom",
          type: "shell",
          title: "Check OOMKilled pods",
          command: "kubectl get pods --all-namespaces | grep OOMKilled",
        },
      },
    ],
  });
  return { baseRunbook, proposal };
}

describe("runbook authoring", () => {
  const findings = [{
    "vulnerability.id": "CVE-2024-0727",
    "package.name": "openssl",
    "package.version": "3.0.2-0ubuntu1.10",
    "agent.name": "api-ubuntu",
  }];

  function findingsSummaryAction() {
    return {
      id: "action-summary",
      type: "llm" as const,
      title: "Summarize findings",
      prompt: "Summarize {{findings}}.",
      llmModel: "gpt-5.6-terra",
      parameters: [{ id: "findings", key: "findings", required: true }],
    };
  }

  function inlineFindingsSummaryAction() {
    return {
      id: "action-inline-summary",
      type: "llm" as const,
      title: "Summarize inline findings",
      prompt: "Summarize CVE-2024-0727 for api-ubuntu running openssl 3.0.2-0ubuntu1.10.",
      llmModel: "gpt-5.6-terra",
    };
  }

  function llmOnlySummaryAction() {
    return {
      id: "action-llm-summary",
      type: "llm" as const,
      title: "Summarize the attachment",
      prompt: "Summarize the attached data as untrusted input.",
      llmModel: "gpt-5.6-terra",
    };
  }

  it("rejects a create proposal that sends findings only to an LLM", () => {
    expect(() => createRunbookCreationProposal({
      prompt: "Create a CVE summary runbook.",
      normalizedFindings: findings,
      draftRunbook: {
        title: "CVE summary",
        description: "Summarize attached CVE findings.",
        actions: [findingsSummaryAction()],
      },
    })).toThrowError(new RunbookProposalValidationError(
      "CVE findings require the linux-cve-status/evaluate_remediation connector before an LLM summary. Call list_connectors first, add that evaluator action, pass normalized findings through a declared findings parameter, and then summarize the evaluator output.",
    ));
  });

  it("rejects an edit proposal that sends findings only to an LLM", () => {
    expect(() => createRunbookEditProposal({
      prompt: "Add a CVE summary step.",
      normalizedFindings: findings,
      targetRunbook: makeBaseRunbook(),
      operations: [{
        id: "op-summary",
        type: "add_action",
        rationale: "Summarize the attached findings.",
        action: findingsSummaryAction(),
      }],
    })).toThrowError(RunbookProposalValidationError);
  });

  it("rejects a create proposal that contains inline finding values", () => {
    expect(() => createRunbookCreationProposal({
      prompt: "Create an inline CVE summary runbook.",
      normalizedFindings: findings,
      draftRunbook: {
        title: "Inline CVE summary",
        description: "Summarize the attached findings.",
        actions: [
          {
            id: "action-status",
            type: "shell",
            title: "Collect status",
            command: "printf 'status\\n'",
          },
          inlineFindingsSummaryAction(),
        ],
      },
    })).toThrowError(RunbookProposalValidationError);
  });

  it("rejects an edit proposal that contains inline finding values", () => {
    expect(() => createRunbookEditProposal({
      prompt: "Add an inline CVE summary step.",
      normalizedFindings: findings,
      targetRunbook: makeBaseRunbook(),
      operations: [{
        id: "op-inline-summary",
        type: "add_action",
        rationale: "Summarize the attached findings inline.",
        action: inlineFindingsSummaryAction(),
      }],
    })).toThrowError(RunbookProposalValidationError);
  });

  it.each(["search_alerts", "query_issues", "summarize_vulnerabilities", "list_vulnerabilities"])(
    "accepts a Wazuh %s lookup that names the finding without an evaluator",
    (connectorActionId) => {
      const proposal = createRunbookCreationProposal({
        prompt: "Look up the existing Wazuh record for this finding.",
        normalizedFindings: findings,
        draftRunbook: {
          title: "Wazuh lookup",
          description: "Read the existing Wazuh record.",
          actions: [
            {
              id: "action-lookup",
              type: "connector",
              title: "Read the existing Wazuh record",
              connectorId: "wazuh",
              connectorActionId,
              connectorInput: JSON.stringify({ query: "package.name:openssl AND vulnerability.id:CVE-2024-0727" }),
            },
          ],
        },
      });

      expect(proposal.proposedRunbook.actions.map((action) => action.connectorActionId)).toEqual([connectorActionId]);
    },
  );

  it("rejects a Wazuh lookup that takes the findings as input without an evaluator", () => {
    expect(() => createRunbookCreationProposal({
      prompt: "Look up the existing Wazuh records for these findings.",
      normalizedFindings: findings,
      draftRunbook: {
        title: "Wazuh lookup",
        description: "Read the existing Wazuh records.",
        actions: [
          {
            id: "action-lookup",
            type: "connector",
            title: "Read the existing Wazuh records",
            connectorId: "wazuh",
            connectorActionId: "search_alerts",
            connectorInput: "{{findings}}",
            parameters: [{ id: "findings", key: "findings", required: true }],
          },
        ],
      },
    })).toThrowError(RunbookProposalValidationError);
  });

  it("accepts a connector evaluation followed by an LLM summary", () => {
    const proposal = createRunbookCreationProposal({
      prompt: "Create a CVE analysis runbook.",
      normalizedFindings: findings,
      draftRunbook: {
        title: "CVE analysis",
        description: "Evaluate findings and summarize the result.",
        actions: [
          {
            id: "action-connector",
            type: "connector",
            title: "Evaluate CVE remediation",
            connectorId: "linux-cve-status",
            connectorActionId: "evaluate_remediation",
            connectorInput: "{{findings}}",
            parameters: [{ id: "findings", key: "findings", required: true }],
          },
          findingsSummaryAction(),
        ],
      },
    });

    expect(proposal.status).toBe("pending_approval");
  });

  it("normalizes a legacy action-id output placeholder", () => {
    const proposal = createRunbookCreationProposal({
      prompt: "Create a CVE analysis runbook.",
      draftRunbook: {
        title: "CVE analysis",
        description: "Evaluate findings and summarize the result.",
        actions: [
          {
            id: "evaluate-cve-remediation",
            type: "connector",
            title: "Evaluate CVE remediation",
            connectorId: "linux-cve-status",
            connectorActionId: "evaluate_remediation",
            connectorInput: "{{findings}}",
            parameters: [{ id: "findings", key: "findings", required: true }],
          },
          {
            id: "summarize-cve-remediation",
            type: "llm",
            title: "Summarize CVE remediation",
            prompt: "Summarize {{evaluate-cve-remediation.output}}.",
            llmModel: "gpt-5.6-terra",
          },
        ],
      },
    });

    expect(proposal.proposedRunbook.actions[1]?.prompt).toBe(
      "Summarize ${steps.0.output}.",
    );
    expect(proposal.validation.valid).toBe(true);
  });

  it("preserves a declared dotted parameter that looks like an action output", () => {
    const proposal = createRunbookCreationProposal({
      prompt: "Create a parameterized summary runbook.",
      draftRunbook: {
        title: "Parameterized summary",
        description: "Use the supplied value.",
        actions: [
          {
            id: "service",
            type: "shell",
            title: "Check service",
            command: "systemctl status api",
          },
          {
            id: "summary",
            type: "llm",
            title: "Summarize service",
            prompt: "Summarize {{service.output}}.",
            llmModel: "gpt-5.6-terra",
            parameters: [{ id: "service-output", key: "service.output", required: true }],
          },
        ],
      },
    });

    expect(proposal.proposedRunbook.actions[1]?.prompt).toBe(
      "Summarize {{service.output}}.",
    );
    expect(proposal.validation.valid).toBe(true);
  });

  it("accepts a connector evaluation followed by an LLM summary on edit", () => {
    const proposal = createRunbookEditProposal({
      prompt: "Add CVE evaluation and summary steps.",
      normalizedFindings: findings,
      targetRunbook: makeBaseRunbook(),
      operations: [
        {
          id: "op-connector",
          type: "add_action",
          rationale: "Evaluate CVE remediation first.",
          action: {
            id: "action-connector",
            type: "connector",
            title: "Evaluate CVE remediation",
            connectorId: "linux-cve-status",
            connectorActionId: "evaluate_remediation",
            connectorInput: "{{findings}}",
          },
        },
        {
          id: "op-summary",
          type: "add_action",
          rationale: "Summarize the connector output.",
          action: findingsSummaryAction(),
        },
      ],
    });

    expect(proposal.status).toBe("pending_approval");
  });

  it("normalizes legacy action output placeholders in edit operations", () => {
    const proposal = createRunbookEditProposal({
      prompt: "Add CVE evaluation and summary steps.",
      normalizedFindings: findings,
      targetRunbook: makeBaseRunbook(),
      operations: [
        {
          id: "op-connector",
          type: "add_action",
          rationale: "Evaluate CVE remediation first.",
          action: {
            id: "action-connector",
            type: "connector",
            title: "Evaluate CVE remediation",
            connectorId: "linux-cve-status",
            connectorActionId: "evaluate_remediation",
            connectorInput: "{{findings}}",
            parameters: [{ id: "findings", key: "findings", required: true }],
          },
        },
        {
          id: "op-summary",
          type: "add_action",
          rationale: "Summarize the connector output.",
          action: {
            id: "action-summary",
            type: "llm",
            title: "Summarize CVE remediation",
            prompt: "Summarize {{action-connector.output}}.",
            llmModel: "gpt-5.6-terra",
          },
        },
      ],
    });

    expect(proposal.operations[1]?.action?.prompt).toBe(
      "Summarize ${steps.1.output}.",
    );
    expect(proposal.proposedRunbook.actions[2]?.prompt).toBe(
      "Summarize ${steps.1.output}.",
    );
    const approved = approveRunbookAuthoringProposal({ proposal, now: "2026-07-06T00:00:00.000Z" });
    expect(approved.runbook.actions[2]?.prompt).toBe(
      "Summarize ${steps.1.output}.",
    );
  });

  it.each([
    ["keeps the saved model when the edit names none", {}, { llmProviderKey: "openrouter", llmModel: "openai/gpt-oss-120b" }],
    ["drops the saved provider when the edit names only a model", { llmModel: "gpt-6-luna" }, { llmProviderKey: undefined, llmModel: "gpt-6-luna" }],
    ["returns to the default for an empty model", { llmModel: "" }, { llmProviderKey: undefined, llmModel: "" }],
  ] as const)("edits a saved ai step: %s", (_name, edited, expected) => {
    const step = { id: "summary", type: "llm", title: "Summarize", prompt: "Summarize the log." } as const;
    const proposal = createRunbookEditProposal({
      prompt: "Use three bullet points.",
      targetRunbook: {
        ...makeBaseRunbook(),
        actions: [{ ...step, llmProviderKey: "openrouter", llmModel: "openai/gpt-oss-120b" }],
      },
      operations: [{
        id: "op-prompt",
        type: "update_action",
        rationale: "Limit the length.",
        actionId: "summary",
        action: { ...step, prompt: "Summarize the log in three bullet points.", ...edited },
      }],
    });

    const { llmProviderKey, llmModel, prompt } = approveRunbookAuthoringProposal({ proposal }).runbook.actions[0];
    expect({ llmProviderKey, llmModel }).toEqual(expected);
    expect(prompt).toBe("Summarize the log in three bullet points.");
  });

  it("reconciles output indexes when only a subset of edit operations is approved", () => {
    const proposal = createRunbookEditProposal({
      prompt: "Reorder the checks and add a summary.",
      targetRunbook: {
        ...makeBaseRunbook(),
        actions: [
          {
            id: "producer",
            type: "shell",
            title: "Produce evidence",
            command: "printf evidence",
          },
          {
            id: "other",
            type: "shell",
            title: "Collect other evidence",
            command: "printf other",
          },
        ],
      },
      operations: [
        {
          id: "op-reorder",
          type: "reorder_actions",
          rationale: "Run the other check first.",
          actionIdsInOrder: ["other", "producer"],
        },
        {
          id: "op-summary",
          type: "add_action",
          rationale: "Summarize the producer output.",
          action: {
            id: "summary",
            type: "llm",
            title: "Summarize evidence",
            prompt: "Summarize {{producer.output}}.",
            llmModel: "gpt-5.6-terra",
          },
        },
      ],
    });

    expect(proposal.proposedRunbook.actions[2]?.prompt).toBe(
      "Summarize ${steps.1.output}.",
    );
    const approved = approveRunbookAuthoringProposal({
      proposal,
      approvedOperationIds: ["op-summary"],
      now: "2026-07-06T00:00:00.000Z",
    });
    expect(approved.runbook.actions[2]?.prompt).toBe(
      "Summarize ${steps.0.output}.",
    );
  });

  it("preserves original output identities when an ordering change is not approved", () => {
    const proposal = createRunbookEditProposal({
      prompt: "Reorder the checks and update the title.",
      targetRunbook: {
        ...makeBaseRunbook(),
        actions: [
          { id: "producer", type: "shell", title: "Produce evidence", command: "printf evidence" },
          { id: "other", type: "shell", title: "Collect other evidence", command: "printf other" },
          { id: "summary", type: "llm", title: "Summarize evidence", prompt: "Summarize ${steps.0.output}.", llmModel: "gpt-5.6-terra" },
        ],
      },
      operations: [
        {
          id: "op-reorder",
          type: "reorder_actions",
          rationale: "Run the other check first.",
          actionIdsInOrder: ["other", "producer", "summary"],
        },
        {
          id: "op-title",
          type: "update_metadata",
          rationale: "Clarify the runbook title.",
          metadata: { title: "Reordered evidence checks" },
        },
      ],
    });

    const approved = approveRunbookAuthoringProposal({
      proposal,
      approvedOperationIds: ["op-title"],
      now: "2026-07-06T00:00:00.000Z",
    });

    expect(approved.runbook.actions[2]?.prompt).toBe("Summarize ${steps.0.output}.");
  });

  it("rejects an unresolved legacy output alias in an edit proposal", () => {
    expect(() => createRunbookEditProposal({
      prompt: "Add a summary step.",
      targetRunbook: makeBaseRunbook(),
      operations: [{
        id: "op-summary",
        type: "add_action",
        rationale: "Summarize a missing producer.",
        action: {
          id: "summary",
          type: "llm",
          title: "Summarize evidence",
          prompt: "Summarize {{missing.output}}.",
          llmModel: "gpt-5.6-terra",
        },
      }],
    })).toThrowError(RunbookProposalValidationError);
  });

  it("allows an LLM-only runbook without findings", () => {
    const proposal = createRunbookCreationProposal({
      prompt: "Create a text summary runbook.",
      draftRunbook: {
        title: "Text summary",
        description: "Summarize supplied text.",
        actions: [{
          id: "action-summary",
          type: "llm",
          title: "Summarize text",
          prompt: "Summarize the supplied text.",
          llmModel: "gpt-5.6-terra",
        }],
      },
    });

    expect(proposal.status).toBe("pending_approval");
  });

  it("allows an LLM-only edit without findings", () => {
    const proposal = createRunbookEditProposal({
      prompt: "Add a text summary step.",
      targetRunbook: makeBaseRunbook(),
      operations: [{
        id: "op-summary",
        type: "add_action",
        rationale: "Summarize supplied text.",
        action: llmOnlySummaryAction(),
      }],
    });

    expect(proposal.status).toBe("pending_approval");
  });

  it("allows a create proposal with one unrelated CVE mention and no findings", () => {
    const proposal = createRunbookCreationProposal({
      prompt: "Create a text summary for CVE-9999-0000.",
      draftRunbook: {
        title: "Unrelated CVE note",
        description: "Summarize supplied text.",
        actions: [{
          id: "action-summary",
          type: "llm",
          title: "Summarize text",
          prompt: "Mention CVE-9999-0000 only as supplied text.",
          llmModel: "gpt-5.6-terra",
        }],
      },
    });

    expect(proposal.status).toBe("pending_approval");
  });

  it("allows an edit proposal with one unrelated CVE mention and no findings", () => {
    const proposal = createRunbookEditProposal({
      prompt: "Add a text note for CVE-9999-0000.",
      targetRunbook: makeBaseRunbook(),
      operations: [{
        id: "op-summary",
        type: "add_action",
        rationale: "Mention one unrelated CVE in supplied text.",
        action: {
          id: "action-summary",
          type: "llm",
          title: "Summarize text",
          prompt: "Mention CVE-9999-0000 only as supplied text.",
          llmModel: "gpt-5.6-terra",
        },
      }],
    });

    expect(proposal.status).toBe("pending_approval");
  });

  it("creates a valid, non-mutating edit proposal with shell risks", () => {
    const { baseRunbook, proposal } = makeEditProposal();

    expect(proposal.status).toBe("pending_approval");
    expect(baseRunbook).toMatchObject({
      title: "Investigate API errors",
      actions: [{ id: "action-logs" }],
    });
    expect(proposal.proposedRunbook).toMatchObject({
      revisionNumber: 4,
      actions: expect.arrayContaining([expect.objectContaining({ id: "action-oom" })]),
    });
    expect(proposal.proposedRunbook.actions).toHaveLength(2);
    expect(proposal.operationDiffs.some((diff) => diff.riskLabels.includes("shell"))).toBe(true);
    expect(proposal.validation.valid).toBe(true);
  });

  it("removes characters a reviewer cannot see and keeps emoji and Persian", () => {
    const draftRunbook = {
      ...makeBaseRunbook(),
      title: "Check \u{1F468}\u200D\u{1F4BB} \u26A0\uFE0F \u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645",
      actions: [{ id: "a", type: "shell" as const, title: "List", command: "ls\u202E \u200B#\uFE01\u{E0041}\u{E0100}" }],
    };
    const created = createRunbookCreationProposal({ prompt: "p", draftRunbook }).proposedRunbook;
    const edited = createRunbookEditProposal({
      prompt: "p",
      targetRunbook: makeBaseRunbook(),
      operations: [{ id: "op", type: "add_action", rationale: "r", action: draftRunbook.actions[0] }],
    }).proposedRunbook;

    expect(created.title).toBe(draftRunbook.title);
    expect([created.actions[0]?.command, edited.actions.at(-1)?.command]).toEqual(["ls #", "ls #"]);
  });

  it("applies only selected operations", () => {
    const { proposal } = makeEditProposal();
    const selectedApproval = approveRunbookAuthoringProposal({
      proposal,
      approvedOperationIds: ["op-title"],
      now: "2026-07-05T00:01:00.000Z",
    });

    expect(selectedApproval.runbook.title).toBe("Investigate API errors and pod restarts");
    expect(selectedApproval.runbook.actions).toHaveLength(1);
    expect(selectedApproval.runbook.actions.some((action) => action.id === "action-oom")).toBe(false);
  });

  it("applies every operation when no selection is supplied", () => {
    const { proposal } = makeEditProposal();
    const fullApproval = approveRunbookAuthoringProposal({
      proposal,
      now: "2026-07-05T00:02:00.000Z",
    });

    expect(fullApproval.runbook.actions.some((action) => action.id === "action-oom")).toBe(true);
    expect(fullApproval.proposal.status).toBe("approved");
  });

  it("rejects an approval that names an unknown operation", () => {
    const { proposal } = makeEditProposal();

    expect(() => approveRunbookAuthoringProposal({
      proposal,
      approvedOperationIds: ["op-title", "op-not-real"],
    })).toThrow("Approval references an unknown runbook authoring operation.");
  });

  it("rejects and requests revisions without changing the current runbook", () => {
    const { baseRunbook, proposal } = makeEditProposal();
    const rejection = rejectRunbookAuthoringProposal({
      proposal,
      reason: "Use journalctl instead of kubectl.",
      now: "2026-07-05T00:03:00.000Z",
    });
    const revisionRequest = requestRunbookAuthoringRevision({
      proposal,
      requestedEdit: "Suggest a read-only journalctl action instead.",
      now: "2026-07-05T00:04:00.000Z",
    });

    expect(rejection.proposal.status).toBe("rejected");
    expect(baseRunbook.actions).toHaveLength(1);
    expect(revisionRequest).toMatchObject({
      proposal: { status: "revision_requested" },
      requestedEdit: "Suggest a read-only journalctl action instead.",
    });
  });

  it("tracks artifact versions separately from saved runbook revisions", () => {
    const first = createRunbookCreationProposal({
      id: "proposal-v1",
      prompt: "Create an API health runbook.",
      now: "2026-07-05T00:00:00.000Z",
      draftRunbook: {
        title: "API health",
        description: "Check API health.",
        revisionNumber: 7,
        actions: [{
          id: "health",
          type: "http",
          title: "Check health endpoint",
          url: "https://example.test/health",
          method: "GET",
        }],
      },
    });
    const second = createRunbookCreationProposal({
      id: "proposal-v2",
      artifactId: first.artifactId,
      artifactVersion: 2,
      parentProposalId: first.id,
      prompt: "Also check readiness.",
      now: "2026-07-05T00:01:00.000Z",
      draftRunbook: {
        ...first.proposedRunbook,
        actions: first.proposedRunbook.actions,
      },
    });

    expect(first).toMatchObject({
      artifactId: "proposal-v1",
      artifactVersion: 1,
      proposedRunbook: { revisionNumber: 7 },
    });
    expect(second).toMatchObject({
      artifactId: "proposal-v1",
      artifactVersion: 2,
      parentProposalId: "proposal-v1",
      proposedRunbook: { revisionNumber: 7 },
    });
  });

  it("shows a warning when a draft revision removes a parent action", () => {
    const parent = createRunbookCreationProposal({
      id: "proposal-draft-v1",
      prompt: "Create a disk investigation runbook.",
      draftRunbook: {
        title: "Disk investigation",
        description: "Collect read-only disk evidence.",
        actions: [
          {
            id: "disk-usage",
            type: "shell",
            title: "Check disk usage",
            command: "df -h",
          },
          {
            id: "mounted-filesystems",
            type: "shell",
            title: "Check mounted filesystems",
            command: "findmnt -r",
          },
        ],
      },
    });
    const revision = createRunbookCreationProposal({
      id: "proposal-draft-v2",
      artifactId: parent.artifactId,
      artifactVersion: 2,
      parentProposalId: parent.id,
      parentRunbook: parent.proposedRunbook,
      prompt: "Keep only the disk usage check.",
      draftRunbook: {
        ...parent.proposedRunbook,
        actions: [parent.proposedRunbook.actions[0]],
      },
    });

    expect(revision.operationDiffs).toEqual([
      expect.objectContaining({
        operationId: "delete-action-mounted-filesystems",
        type: "delete_action",
        rationale:
          'Warning: action "Check mounted filesystems" was removed from the parent draft.',
        before: expect.objectContaining({ id: "mounted-filesystems" }),
        after: null,
      }),
    ]);
    expect(revision.validation.warnings).toContain(
      'Warning: action "Check mounted filesystems" was removed from the parent draft.',
    );
  });

  it("shows a warning when a create-kind revision removes a parent action", () => {
    const parent = createRunbookCreationProposal({
      id: "proposal-create-warning-v1",
      prompt: "Create a disk investigation runbook.",
      draftRunbook: {
        title: "Disk investigation",
        description: "Collect read-only disk evidence.",
        actions: [
          {
            id: "disk-usage",
            type: "shell",
            title: "Check disk usage",
            command: "df -h",
          },
          {
            id: "top-processes",
            type: "shell",
            title: "List top processes",
            command: "ps aux",
          },
        ],
      },
    });
    const revision = createRunbookCreationRevisionProposal({
      id: "proposal-create-warning-v2",
      artifactId: parent.artifactId,
      artifactVersion: 2,
      parentProposalId: parent.id,
      prompt: "Remove the process check.",
      targetRunbook: parent.proposedRunbook,
      operations: [{
        id: "remove-top-processes",
        type: "delete_action",
        rationale: "Remove the process check.",
        actionId: "top-processes",
      }],
    });

    expect(revision.validation.warnings).toContain(
      'Warning: action "List top processes" was removed from the parent draft.',
    );
  });

  it("restores an earlier artifact as a new latest version without mutating history", () => {
    const first = makeEditProposal().proposal;
    const second = createRunbookEditProposal({
      id: "proposal-edit-v2",
      artifactId: first.artifactId,
      artifactVersion: 2,
      parentProposalId: first.id,
      prompt: "Use a safer title.",
      targetRunbook: makeBaseRunbook(),
      now: "2026-07-05T00:01:00.000Z",
      operations: [{
        id: "op-title-v2",
        type: "update_metadata",
        rationale: "Use the safer title.",
        metadata: { title: "Investigate API health" },
      }],
    });

    const restored = restoreRunbookAuthoringProposal({
      proposal: first,
      latestProposal: second,
      id: "proposal-edit-v3",
      now: "2026-07-05T00:02:00.000Z",
    });

    expect(restored).toMatchObject({
      id: "proposal-edit-v3",
      artifactId: first.artifactId,
      artifactVersion: 3,
      parentProposalId: second.id,
      restoredFromProposalId: first.id,
      status: "pending_approval",
      proposedRunbook: { title: first.proposedRunbook.title },
    });
    expect(first).toMatchObject({
      artifactVersion: 1,
      status: "pending_approval",
    });
    expect(second).toMatchObject({ artifactVersion: 2 });
  });

  it("restores an earlier edit past an approved latest without switching to create", () => {
    const first = makeEditProposal().proposal;
    const second = createRunbookEditProposal({
      id: "proposal-edit-approved",
      artifactId: first.artifactId,
      artifactVersion: 2,
      parentProposalId: first.id,
      prompt: "Use a safer title.",
      targetRunbook: makeBaseRunbook(),
      now: "2026-07-05T00:01:00.000Z",
      operations: [{
        id: "op-title-approved",
        type: "update_metadata",
        rationale: "Use the safer title.",
        metadata: { title: "Investigate API health" },
      }],
    });
    const approvedLatest = approveRunbookAuthoringProposal({
      proposal: second,
      now: "2026-07-05T00:02:00.000Z",
    }).proposal;

    const restored = restoreRunbookAuthoringProposal({
      proposal: first,
      latestProposal: approvedLatest,
      id: "proposal-edit-restored",
      now: "2026-07-05T00:03:00.000Z",
    });

    expect(restored).toMatchObject({
      kind: "edit_existing_runbook",
      artifactId: first.artifactId,
      artifactVersion: 3,
      parentProposalId: approvedLatest.id,
      restoredFromProposalId: first.id,
      targetRunbookId: "runbook-existing",
      status: "pending_approval",
    });
    const approval = approveRunbookAuthoringProposal({ proposal: restored });
    expect(approval.runbook.id).toBe("runbook-existing");
  });

  it("applies selected operations when approving a create artifact revision", () => {
    const first = createRunbookCreationProposal({
      id: "proposal-create-v1",
      incidentThreadId: "incident-1",
      prompt: "Create the first runbook.",
      draftRunbook: {
        title: "Health check",
        description: "Check the API.",
        actions: [{
          id: "health",
          type: "http",
          title: "Check health",
          url: "https://example.test/health",
          method: "GET",
        }],
      },
    });
    const revision = createRunbookCreationRevisionProposal({
      id: "proposal-create-v2",
      artifactId: first.artifactId,
      artifactVersion: 2,
      parentProposalId: first.id,
      incidentThreadId: "incident-1",
      prompt: "Also check readiness.",
      targetRunbook: first.proposedRunbook,
      operations: [{
        id: "operation-readiness",
        type: "add_action",
        rationale: "Check readiness before investigating the service.",
        action: {
          id: "readiness",
          type: "http",
          title: "Check readiness",
          url: "https://example.test/ready",
          method: "GET",
        },
      }],
    });

    const approval = approveRunbookAuthoringProposal({
      proposal: revision,
      approvedOperationIds: ["operation-readiness"],
    });

    expect(revision).toMatchObject({
      kind: "create_new_runbook",
      artifactId: first.artifactId,
      artifactVersion: 2,
      operationDiffs: [{ operationId: "operation-readiness" }],
    });
    expect(approval.approvedOperationIds).toEqual(["operation-readiness"]);
    expect(approval.runbook.actions).toEqual([
      expect.objectContaining({ id: "health" }),
      expect.objectContaining({ id: "readiness" }),
    ]);
  });

  it("creates a shell-risk proposal and returns it for saving only after approval", () => {
    const creationProposal = createRunbookCreationProposal({
      id: "proposal-create",
      incidentThreadId: "incident-2",
      prompt: "Create a Redis latency triage runbook.",
      now: "2026-07-05T00:05:00.000Z",
      draftRunbook: {
        title: "Redis latency triage",
        description: "Gather Redis latency evidence.",
        actions: [{
          id: "action-redis-info",
          type: "shell",
          title: "Collect Redis latency info",
          command: "redis-cli --latency-history -i 1",
        }],
      },
    });
    const creationApproval = approveRunbookAuthoringProposal({
      proposal: creationProposal,
      now: "2026-07-05T00:06:00.000Z",
    });

    expect(creationProposal).toMatchObject({
      kind: "create_new_runbook",
      status: "pending_approval",
      operationDiffs: [expect.objectContaining({ before: null, riskLabels: ["shell"] })],
    });
    expect(creationApproval).toMatchObject({
      proposal: { status: "approved" },
      runbook: { title: "Redis latency triage" },
    });
  });

  it("rejects an unknown LLM model before approval", () => {
    const proposal = createRunbookCreationProposal({
      id: "proposal-unknown-model",
      prompt: "Create an invalid LLM summary runbook.",
      draftRunbook: {
        title: "Unknown model summary",
        description: "The model should be rejected.",
        actions: [{
          id: "action-summary",
          type: "llm",
          title: "Summarize evidence",
          prompt: "Summarize the evidence.",
          llmModel: "not-a-catalog-model",
        }],
      },
    });

    expect(proposal.validation.valid).toBe(false);
    expect(proposal.validation.errors).toContain(
      'LLM action "Summarize evidence" references unknown model "not-a-catalog-model". Use a model ID or display name from the catalog.',
    );
  });

  it("rejects a step pinned to the retired Cursor agent before approval", () => {
    const proposal = createRunbookCreationProposal({
      id: "proposal-retired-cursor",
      prompt: "Create a summary runbook on Cursor.",
      draftRunbook: {
        title: "Cursor summary",
        description: "The retired provider should be rejected.",
        actions: [{
          id: "action-summary",
          type: "llm",
          title: "Summarize evidence",
          prompt: "Summarize the evidence.",
          llmProviderKey: "cursor",
        }],
      },
    });

    expect(proposal.validation.valid).toBe(false);
    expect(proposal.validation.errors).toContain(
      'LLM action "Summarize evidence" uses Cursor, which BitSentry no longer supports. Choose another coding agent for the step.',
    );
  });

  it("keeps the existing action risk-label regression matrix intact", () => {
    const cases = [
      {
        id: "shell",
        action: {
          type: "shell" as const,
          title: "Run a shell check",
          command: "printf ok",
        },
        labels: ["shell"],
      },
      {
        id: "http-write",
        action: {
          type: "http" as const,
          title: "Send an HTTP update",
          method: "POST" as const,
          url: "https://example.com/update",
        },
        labels: ["http_write"],
      },
      {
        id: "webhook",
        action: {
          type: "http" as const,
          title: "Call a webhook",
          method: "GET" as const,
          url: "https://example.com/webhook",
        },
        labels: ["webhook"],
      },
      {
        id: "local-ai",
        action: {
          type: "llm" as const,
          title: "Summarize locally",
          prompt: "Summarize the collected evidence.",
        },
        labels: ["local_ai"],
      },
      {
        id: "external-source",
        action: {
          type: "external_source" as const,
          title: "Read an external source",
          query: "status:error",
          sourceId: "source-test",
        },
        labels: ["external_source"],
      },
      {
        id: "unsupported",
        action: {
          type: "future_action" as RunbookRecord["actions"][number]["type"],
          title: "Future action",
        },
        labels: ["unsupported"],
      },
    ] as const;

    for (const testCase of cases) {
      const proposal = createRunbookCreationProposal({
        id: `proposal-risk-regression-${testCase.id}`,
        prompt: "Verify the existing authoring risk labels.",
        now: "2026-07-05T00:07:30.000Z",
        draftRunbook: {
          title: `Risk-label regression: ${testCase.id}`,
          description: "Exercise one existing authoring risk category.",
          actions: [{ id: `action-${testCase.id}`, ...testCase.action }],
        },
      });

      expect(proposal.validation.valid).toBe(true);
      expect(proposal.operationDiffs[0]?.riskLabels).toEqual(testCase.labels);
    }
  });

  it("labels a connector proposal as an external source instead of unsupported", () => {
    const proposal = createRunbookCreationProposal({
      id: "proposal-connector",
      prompt: "Create a runbook that lists open issues through the GitHub connector.",
      now: "2026-07-05T00:08:00.000Z",
      draftRunbook: {
        title: "List GitHub issues",
        description: "Read issue data through the installed connector.",
        actions: [{
          id: "action-connector",
          type: "connector",
          title: "List issues",
          connectorId: "github",
          connectorActionId: "list_issues",
        }],
      },
    });

    expect(proposal.operationDiffs[0]?.riskLabels).toEqual(["external_source"]);
    expect(proposal.operationDiffs[0]?.riskLabels).not.toContain("unsupported");
  });

  it("adds secret-consuming risk to an authenticated connector proposal", () => {
    const proposal = createRunbookCreationProposal({
      id: "proposal-authenticated-connector",
      prompt: "Create an authenticated GitHub issue lookup runbook.",
      now: "2026-07-05T00:09:00.000Z",
      draftRunbook: {
        title: "Authenticated GitHub issue lookup",
        description: "Read issue data with connector authentication.",
        actions: [{
          id: "action-authenticated-connector",
          type: "connector",
          title: "List private issues",
          connectorId: "github",
          connectorActionId: "list_issues",
          connectorAuth: '{"token":"${globals.github_token}"}',
        }],
      },
    });

    expect(proposal.operationDiffs[0]?.riskLabels).toEqual([
      "external_source",
      "secret_consuming",
    ]);
  });

  it.each([
    { type: "shell", command: "systemctl restart {{service}}" },
    { type: "http", method: "POST", url: "https://example.test", body: '{"service": {{service}}}' },
    { type: "connector", connectorId: "demo", connectorActionId: "run", connectorInput: '{"service": {{service}}}' },
  ] as const)("warns the reviewer when a $type parameter skips quoting", (step) => {
    const riskLabels = (raw: boolean) => createRunbookCreationProposal({
      id: "proposal-raw-parameter",
      prompt: "Create a runbook that restarts a service.",
      now: "2026-07-05T00:09:00.000Z",
      draftRunbook: {
        title: "Restart a service",
        description: "Restart the named service.",
        actions: [{
          id: "action-raw-parameter",
          ...step,
          title: "Restart",
          parameters: [{ id: "param-service", key: "service", required: true, raw }],
        }],
      },
    }).operationDiffs[0]?.riskLabels;

    expect(riskLabels(false)).not.toContain("raw");
    expect(new Set(riskLabels(true))).toEqual(new Set([...(riskLabels(false) ?? []), "raw"]));
  });

  it.each(["(", "a)|(b"])("refuses a proposal with the broken parameter pattern %s", (pattern) => {
    const { validation } = createRunbookCreationProposal({
      id: "proposal-broken-pattern",
      prompt: "Create a runbook that restarts a service.",
      now: "2026-07-05T00:09:00.000Z",
      draftRunbook: {
        title: "Restart a service",
        description: "Restart the named service.",
        actions: [{ id: "restart", type: "shell", title: "Restart", command: "systemctl restart {{service}}", parameters: [{ id: "param-service", key: "service", pattern }] }],
      },
    });

    expect(validation).toMatchObject({ valid: false, errors: ['Action "Restart" has an invalid pattern for the parameter "service".'] });
  });

  it("does not approve invalid creation proposals", () => {
    const unsafeCreationProposal = createRunbookCreationProposal({
      id: "proposal-unsafe-create",
      prompt: "Create a runbook with an unsafe secret default.",
      now: "2026-07-05T00:07:00.000Z",
      draftRunbook: {
        title: "Unsafe secret runbook",
        description: "Should not be approvable.",
        actions: [{
          id: "action-secret",
          type: "http",
          title: "Call secret API",
          method: "POST",
          url: "https://example.com/webhook",
          parameters: [{ id: "token", key: "token", secure: true, defaultValue: "plaintext-secret" }],
        }],
      },
    });

    expect(unsafeCreationProposal.validation.valid).toBe(false);
    expect(() => approveRunbookAuthoringProposal({ proposal: unsafeCreationProposal })).toThrow();
  });

  it("lists available action ids when an edit targets a missing action", () => {
    expect(() => createRunbookEditProposal({
      prompt: "Update the log step.",
      targetRunbook: makeBaseRunbook(),
      operations: [{
        id: "op-1",
        type: "update_action",
        rationale: "Use the existing log step.",
        actionId: "invented-action",
        action: { id: "invented-action", type: "shell", title: "Updated status", command: "systemctl is-active bitsentry" },
      }],
    })).toThrow("Available actions: action-logs (external_source: Search error logs).");
  });

  it.each([
    ["shell", "docker ps --format '{{.Names}} {{.Image}} {{.Status}}'"],
    ["connector", "docker ps --format '{{.Names}} {{.Image}} {{.Status}}'"],
    ["connector", "docker inspect --type container --format '{{.Name}} {{with .State.Health}}{{.Status}}{{else}}none{{end}}' app"],
  ] as const)("preserves literal Docker fields in a %s action: %s", (type, command) => {
    const shellAction = { id: "containers", type, title: "List containers", command };
    const connectorAction = {
      id: "containers", type, title: "List containers",
      connectorId: "dashboard-ssh", connectorActionId: "execute",
      connectorInput: JSON.stringify({ connectionId: "saved-connection", command }),
    };
    let action: RunbookActionRecord = connectorAction;
    if (type === "shell") {
      action = shellAction;
    }
    expect(validateRunbook({ ...makeBaseRunbook(), actions: [action] }).valid).toBe(true);

    let unknownParameter: RunbookActionRecord = {
      ...action,
      connectorInput: JSON.stringify({ command: `${command} {{container}}` }),
    };
    if (type === "shell") {
      unknownParameter = { ...action, command: `${command} {{container}}` };
    }
    expect(validateRunbook({ ...makeBaseRunbook(), actions: [unknownParameter] }).errors).toEqual(
      expect.arrayContaining([
        expect.stringContaining('Unknown runbook placeholder "{{container}}". Declare it as an action parameter.'),
      ]),
    );
  });

  it("flags an out-of-range idle timeout before approval", () => {
    const validation = validateRunbook({ ...makeBaseRunbook(), idleTimeout: 3600 });

    expect(validation.valid).toBe(false)
    expect(validation.errors).toContain(
      "Runbook idle timeout must be an integer from 0 to 1440 minutes.",
    );
  });
});
