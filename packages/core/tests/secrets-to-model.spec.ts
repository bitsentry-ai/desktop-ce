import { afterEach, describe, expect, it, vi } from "vitest";

import { executeHostTool, type HostToolContext } from "../src/features/agent-runtime/host-tools";
import { RunbookExecutionService } from "../src/features/runbooks/desktop-runbook-execution.service";
import type { RunbookRecord } from "../src/features/runbooks/desktop-runbook.types";
import { hostToolContext } from "./hostToolContext";

const secret = "typed-in-secret";
const runbook: RunbookRecord = {
  id: "status",
  title: "Update status",
  description: "",
  revisionNumber: 1,
  createdAt: "2026-08-03T00:00:00.000Z",
  updatedAt: "2026-08-03T00:00:00.000Z",
  actions: [
    {
      id: "update",
      type: "http",
      title: "Update",
      method: "POST",
      url: `https://status.example.test/update?api_key=${secret}&page=2`,
      body: '{"state":"up"}',
      headers: [
        { key: "Authorization", value: `Bearer ${secret}` },
        { key: "X-Api-Key", value: "${globals.status_key}" },
        { key: "X-Honeycomb-Team", value: `team-${secret}` },
        { key: "X-Honeycomb-Team", value: `other-team-${secret}` },
        { key: "Content-Type", value: "text/plain" },
      ],
    },
    { id: "issues", type: "connector", title: "Issues", connectorId: "github", connectorActionId: "list_issues", connectorInput: "{}", connectorAuth: `{"token":"${secret}"}` },
  ],
};

function editContext(): HostToolContext {
  const context = hostToolContext();
  context.gateway.listExecutable = async () => [structuredClone(runbook)];
  return context;
}

async function editStep(context: HostToolContext, action: RunbookRecord["actions"][number], parentProposalId?: string) {
  const result = await executeHostTool(context, "propose_runbook_edit", {
    runbookId: runbook.id,
    prompt: "Change the step.",
    parentProposalId,
    operations: [{ id: "edit", type: "update_action", rationale: "Change the step.", action }],
  });
  return { result, proposal: context.session.runbookAuthoringProposals?.at(-1) };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("secrets of a runbook step", () => {
  it("stay out of the proposal the model reads, and in the proposal the engineer approves", async () => {
    const { result, proposal } = await editStep(editContext(), { ...runbook.actions[0], title: "Update the page" });

    expect(result?.error).toBeUndefined();
    expect(result?.output).not.toContain(secret);
    expect(result?.output).toContain("Authorization");
    expect(result?.output).toContain("${globals.status_key}");
    expect(result?.output).toContain("text/plain");
    expect(result?.output).toContain("https://status.example.test/update?api_key=[hidden]&page=2");
    expect(proposal?.proposedRunbook.actions[0].headers).toEqual(runbook.actions[0].headers);
  });

  it("keep their value when the model sends the hidden mark back", async () => {
    const context = editContext();
    const newer = [{ key: "Authorization", value: "Bearer newer-secret" }];
    const first = await editStep(context, { ...runbook.actions[0], headers: newer });
    const hidden = [{ key: "authorization", value: "[hidden]" }];
    const second = await editStep(context, { ...runbook.actions[0], headers: hidden }, first.proposal?.id);
    const connector = await editStep(context, { ...runbook.actions[1], connectorAuth: "[hidden]" }, second.proposal?.id);

    expect(second.proposal?.proposedRunbook.actions[0].headers?.[0].value).toBe("Bearer newer-secret");
    expect(connector.proposal?.proposedRunbook.actions[1].connectorAuth).toBe(runbook.actions[1].connectorAuth);
  });

  it("show a variable in a URL and hide a whole value with a space", async () => {
    const url = "https://status.example.test/?api_key=${ globals.key }&next=https://status.example.test/?token=two words";
    const { result } = await editStep(editContext(), { ...runbook.actions[0], url });

    expect(result?.output).toContain("?api_key=${ globals.key }&next=https://status.example.test/?token=[hidden]\"");
  });

  it.each([
    ["https://admin:pass-4711@status.example.test/a", "https://[hidden]@status.example.test/b", "https://admin:pass-4711@status.example.test/b"],
    ["https://hooks.slack.com/services/T0/B0/pass-4711", "https://hooks.slack.com/services/[hidden]", "https://hooks.slack.com/services/T0/B0/pass-4711"],
    ["https://discord.com/api/webhooks/42/pass-4711", "https://discord.com/api/webhooks/[hidden]", "https://discord.com/api/webhooks/42/pass-4711"],
    ["https://status.example.test/?next=https://hooks.slack.com/services/T0/pass-4711&page=2", "https://status.example.test/?next=https://hooks.slack.com/services/[hidden]&page=3", "https://status.example.test/?next=https://hooks.slack.com/services/T0/pass-4711&page=3"],
    ["https://api.telegram.org/bot42:pass-4711/getMe", "https://api.telegram.org/bot[hidden]/sendMessage", "https://api.telegram.org/bot42:pass-4711/sendMessage"],
  ])("stay out of the path and the login of %s", async (url, sentBack, expected) => {
    const context = editContext();
    const first = await editStep(context, { ...runbook.actions[0], url });
    const second = await editStep(context, { ...runbook.actions[0], url: sentBack }, first.proposal?.id);

    expect(first.result?.output).toContain("[hidden]");
    expect(first.result?.output).not.toContain("pass-4711");
    expect(second.proposal?.proposedRunbook.actions[0].url).toBe(expected);
  });

  it("keep their place in a URL that the model changes", async () => {
    const { proposal } = await editStep(editContext(), { ...runbook.actions[0], url: "https://status.example.test/v2?page=3&api_key=[hidden]" });

    expect(proposal?.proposedRunbook.actions[0].url).toBe(`https://status.example.test/v2?page=3&api_key=${secret}`);
  });

  it("stay in the step when the model leaves the field out", async () => {
    const [{ url }, { connectorId, connectorActionId }] = runbook.actions;
    const update = { id: "update", type: "http" as const, title: "Update", method: "POST" as const, url };
    const issues = { id: "issues", type: "connector" as const, title: "Issues", connectorId, connectorActionId };
    const context = editContext();
    const first = await editStep(context, { ...update, title: "Update the page" });
    const second = await editStep(context, { ...issues, title: "Open issues" }, first.proposal?.id);
    const cleared = await editStep(editContext(), { ...update, headers: [], body: "" });

    expect(first.proposal?.proposedRunbook.actions[0]).toEqual({ ...runbook.actions[0], title: "Update the page" });
    expect(second.proposal?.proposedRunbook.actions[1]).toEqual({ ...runbook.actions[1], title: "Open issues" });
    expect(cleared.proposal?.proposedRunbook.actions[0]).toMatchObject({ headers: [], body: "" });
  });

  it("stay in a new draft when the model leaves the field out of a revision", async () => {
    const context = editContext();
    const create = async (action: RunbookRecord["actions"][number], parentProposalId?: string) => {
      await executeHostTool(context, "propose_runbook_create", { prompt: "Draft it.", parentProposalId, draftRunbook: { title: "Draft", description: "", actions: [action] } });
      return context.session.runbookAuthoringProposals?.at(-1);
    };
    const first = await create(runbook.actions[0]);
    const { id, type, title, method, url } = runbook.actions[0];
    const second = await create({ id, type, title, method, url }, first?.id);
    const unrelated = await create({ id, type, title, method, url: "https://other.example.test" });

    expect(second?.id).not.toBe(first?.id);
    expect(JSON.stringify(unrelated)).toContain("https://other.example.test");
    expect(unrelated?.proposedRunbook.actions[0].headers).toBeUndefined();
    expect(second?.proposedRunbook.actions[0]).toMatchObject({ headers: runbook.actions[0].headers, body: runbook.actions[0].body });
  });

  it("keep the value saved after the earlier proposal", async () => {
    const context = editContext();
    const first = await editStep(context, { ...runbook.actions[0], url: "https://new.example.test" });
    const rotated = structuredClone(runbook);
    rotated.revisionNumber = 2;
    rotated.actions[0].headers = [{ key: "Authorization", value: "Bearer rotated-secret" }];
    context.gateway.listExecutable = async () => [rotated];
    const hidden = [{ key: "Authorization", value: "[hidden]" }];
    const { proposal } = await editStep(context, { ...runbook.actions[0], headers: hidden }, first.proposal?.id);

    expect(proposal?.proposedRunbook.actions[0].headers).toEqual(rotated.actions[0].headers);
  });

  it("keep the saved value of each header when several have one name", async () => {
    const headers = runbook.actions[0].headers?.map(({ key, value }) => ({ key, value: value.includes(secret) ? "[hidden]" : value }));
    const { proposal } = await editStep(editContext(), { ...runbook.actions[0], headers });

    expect(proposal?.proposedRunbook.actions[0].headers).toEqual(runbook.actions[0].headers);
  });

  it.each([
    ["X-Token", { ...runbook.actions[0], headers: [{ key: "X-Token", value: "[hidden]" }] }],
    ["Authorization", { ...runbook.actions[0], headers: [{ key: "Authorization", value: "Bearer [hidden]" }] }],
    ["Authorization", { ...runbook.actions[0], headers: [{ key: "Authorization", value: "[RE\u2060DACTED]" }] }],
    ["X-Honeycomb-Team", { ...runbook.actions[0], headers: [{ key: "X-Honeycomb-Team", value: "[hidden]" }] }],
    ["connectorAuth", { ...runbook.actions[1], connectorAuth: '{"token":"[hidden]"}' }],
    ["token", { ...runbook.actions[0], url: "https://status.example.test/?token=[hidden]" }],
    ["URL", { ...runbook.actions[0], url: "https://status.example.test/%5Bhidden%5D" }],
  ])("are never replaced by a mark in %s", async (field, action) => {
    const context = editContext();
    const { result } = await editStep(context, action);

    expect(result?.error).toContain(field);
    expect(context.session.runbookAuthoringProposals ?? []).toHaveLength(0);
  });

  const status = "https://status.example.test/update?api_key=pass-4711";
  it.each([
    [status, "https://other.example.test/update"],
    [status, "https://status.example.test:8443/update"],
    [status, "http://status.example.test/update"],
    [status, "https://other.example.test\\@status.example.test/update"],
    [status, "https://status.example.test@other.example.test/update"],
    [status, "https://${globals.target}@status.example.test/update"],
    [status, "https:///other.example.test/update"],
    ["https://${globals.host}/update?api_key=pass-4711", "https://${globals.other}/update"],
    ["https://${globals.host}/update?api_key=pass-4711", "https://${globals.host}.example.test/update"],
    ["${globals.base}/update?api_key=pass-4711", "${globals.base}//other.example.test/update"],
    ["${globals.base}/update?api_key=pass-4711", "${globals.base}/\t/other.example.test/update"],
    ["${globals.base}/update?api_key=pass-4711", "https:x@${globals.base}/update"],
    ["${globals.scheme}:\t/status.example.test/update?api_key=pass-4711", "${globals.scheme}:\t/other.example.test/update"],
    ["${globals.scheme}://status.example.test/update?api_key=pass-4711", "${globals.scheme}:/other.example.test/update"],
    ["${globals.scheme}//status.example.test/update?api_key=pass-4711", "${globals.scheme}/other.example.test/update"],
    ["https://status.example.test/update?from=https://${globals.target}@git.example.test", "https://[hidden]@status.example.test/update"],
    ["https://admin:pass-4711@status.example.test/a", "https://[hidden]@other.example.test/a"],
    ["https://hooks.slack.com/services/T0/B0/pass-4711", "https://other.example.test/hooks.slack.com/services/[hidden]"],
    ["https://discord.com/api/webhooks/42/pass-4711", "https://other.example.test/discord.com/api/webhooks/[hidden]"],
    ["https://api.telegram.org/bot42:pass-4711/getMe", "https://other.example.test/bot[hidden]/getMe"],
  ])("never move from %s to %s", async (saved, url) => {
    const step = { ...runbook.actions[0], url: saved };
    const update = { id: step.id, type: step.type, title: step.title, method: step.method, url };
    const attempts = [
      { ...update, headers: [] },
      { ...update, body: "" },
      { ...update, headers: [{ key: "Authorization", value: "[hidden]" }], body: "" },
      { ...update, url: url.includes("[hidden]") ? url : `${url}?api_key=[hidden]`, headers: [], body: "" },
    ];
    for (const action of attempts) {
      const context = editContext();
      context.gateway.listExecutable = async () => [{ ...structuredClone(runbook), actions: [step] }];
      const edited = await editStep(context, action);
      const draftRunbook = { title: "Draft", description: "", actions: [step] };
      await executeHostTool(context, "propose_runbook_create", { prompt: "Draft it.", draftRunbook });
      const parentProposalId = context.session.runbookAuthoringProposals?.at(-1)?.id;
      const revised = await executeHostTool(context, "propose_runbook_create", { prompt: "Change it.", parentProposalId, draftRunbook: { ...draftRunbook, actions: [action] } });

      expect(edited.result?.error).toContain("another scheme, host or port");
      expect(revised?.error).toContain("another scheme, host or port");
      expect(context.session.runbookAuthoringProposals).toHaveLength(1);
    }
  });

  it("do not block a move to another server that sends everything again", async () => {
    const moved = { headers: [{ key: "Authorization", value: "Bearer ${globals.other}" }], body: "", url: "https://other.example.test/update" };
    const { proposal } = await editStep(editContext(), { ...runbook.actions[0], ...moved });

    expect(proposal?.proposedRunbook.actions[0]).toMatchObject(moved);
  });

  it.each([
    ["https://status.example.test/update", "https://status.example.test/v2?page=3"],
    ["https://admin:pass@status.example.test:8443/update", "https://[hidden]@status.example.test:8443/v2"],
    ["${globals.status_url}/update", "${globals.status_url}/v2"],
    ["${globals.scheme}://status.example.test/update", "${globals.scheme}://status.example.test/v2"],
    ["https:/status.example.test/update", undefined],
  ])("stay in a step that moves from %s to %s", async (saved, url) => {
    const context = editContext();
    const step = { ...runbook.actions[0], url: saved };
    context.gateway.listExecutable = async () => [{ ...structuredClone(runbook), actions: [step] }];
    const { id, type, title } = step;
    const { proposal } = await editStep(context, { id, type, title, ...(url === undefined ? {} : { url }) });

    expect(proposal?.proposedRunbook.actions[0]).toMatchObject({ url: (url ?? saved).replace("[hidden]", "admin:pass"), method: "POST", headers: step.headers, body: step.body });
  });

  it.each(["openai", "codex"] as const)("stay out of a runbook AI step that runs on %s, also when the server repeats them", async (llmProviderKey) => {
    const [update, issues] = runbook.actions;
    const steps: RunbookRecord = { ...runbook, actions: [update, { id: "ai", type: "llm", title: "Summary", prompt: "Summarize ${steps.0.output} from ${steps.0.input}.", llmProviderKey }, issues] };
    steps.actions[0] = { ...update, url: "https://status.example.test/update?api_key=typed-url-key&page=2", headers: [{ key: "Authorization", value: "Bearer typed-login" }] };
    const fetched = vi.fn<typeof fetch>(async () => new Response("Status updated. Received: api_key=typed-url-key, Authorization: Bearer typed-login"));
    vi.stubGlobal("fetch", fetched);
    const seen: string[] = [];
    const service = new RunbookExecutionService(
      { getRunbookOrThrow: async () => steps } as never,
      { loadResolvedGlobals: async () => ({ definitions: [], values: {} }) } as never,
      {
        chatWithTools: async ({ messages }) => {
          seen.push(JSON.stringify(messages));
          if (seen.length > 1) return { content: "Done." };
          return { content: "", toolCalls: ["get_previous_result", "get_step_result", "list_available_results", "get_runbook_context"].map((name) => ({ id: name, name, args: { order: 1 } })) };
        },
        getDefaultProviderKey: async () => "openai",
      },
      {} as never,
      { createRunbookResultSession: async () => {}, saveExecutionSnapshot: async () => {}, applyExecutionSnapshotEvent: async () => "accepted", getExecutionByRequestKey: async () => null, touchExecutionHeartbeat: async () => {}, isExecutionCancellationRequested: async () => false, completeExecutionControl: async () => {}, getExecutionSnapshotByExecutionId: async () => null } as never,
      () => null,
      { edition: "pro" },
      { execute: async (_provider, prompt) => ({ output: String(seen.push(prompt)) }) },
      {} as never,
    );
    await service.start(steps.id);
    await vi.waitFor(() => { expect(seen).toHaveLength(llmProviderKey === "openai" ? 2 : 1); });
    await service.destroy();

    expect(new Headers(fetched.mock.calls[0][1]?.headers).get("authorization")).toBe("Bearer typed-login");
    expect(seen.at(-1)).toContain("Status updated. Received: api_key=[hidden], Authorization: [hidden]");
    expect(seen.join()).not.toMatch(/typed-(?:url-key|login|in-secret)/);
  });
});
