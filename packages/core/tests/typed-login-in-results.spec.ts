import { afterEach, describe, expect, it, vi } from "vitest";

import { RunbookExecutionService } from "../src/features/runbooks/desktop-runbook-execution.service";
import { parseExecutionSnapshot } from "../src/features/runbooks/desktop-runbook-result.store";
import type { RunbookActionRecord, RunbookExecutionRecord, RunbookRecord } from "../src/features/runbooks/desktop-runbook.types";
import { withoutTypedLogins } from "../src/features/runbooks/hidden-values";

const login = "typed-login-4711";

function runWith(input: NonNullable<RunbookExecutionRecord["steps"][number]["input"]>, rest: Partial<RunbookExecutionRecord["steps"][number]> = {}): RunbookExecutionRecord {
  return {
    executionId: "run-1",
    runbookId: "status",
    runbookRevisionNumber: 1,
    runbookTitle: "Update status",
    status: "completed",
    startedAt: "2026-08-03T00:00:00.000Z",
    completedAt: "2026-08-03T00:00:01.000Z",
    source: "manual",
    steps: [{ actionId: "update", order: 1, type: "http", title: "Update", status: "completed", input, ...rest }],
  };
}

async function runSteps(actions: RunbookActionRecord[], answer: (init?: RequestInit) => string, parameterValues?: Record<string, string>) {
  const fetched = vi.fn<typeof fetch>(async (_url, init) => new Response(answer(init)));
  vi.stubGlobal("fetch", fetched);
  const saved: RunbookExecutionRecord[] = [];
  const runbook: RunbookRecord = { id: "status", title: "Update status", description: "", revisionNumber: 1, createdAt: "", updatedAt: "", actions };
  const service = new RunbookExecutionService(
    { getRunbookOrThrow: async () => runbook } as never,
    { loadResolvedGlobals: async () => ({ definitions: [], values: {} }) } as never,
    {} as never,
    {} as never,
    {
      createRunbookResultSession: async ({ snapshot }: { snapshot: RunbookExecutionRecord }) => { saved.push(snapshot); },
      saveExecutionSnapshot: async () => {},
      applyExecutionSnapshotEvent: async (_id: string, { snapshot }: { snapshot: RunbookExecutionRecord }) => { saved.push(snapshot); return "accepted"; },
      getExecutionByRequestKey: async () => null,
      touchExecutionHeartbeat: async () => {},
      isExecutionCancellationRequested: async () => false,
      completeExecutionControl: async () => {},
      getExecutionSnapshotByExecutionId: async () => null,
    } as never,
    () => null,
    { edition: "pro" },
    {} as never,
    {} as never,
  );
  const shown: RunbookExecutionRecord[] = [];
  service.subscribe(({ execution }) => { shown.push(execution); });
  await service.start(runbook.id, { parameterValues });
  await vi.waitFor(() => { expect(["completed", "failed"]).toContain(saved.at(-1)?.status); });
  await service.destroy();
  return { fetched, saved, shown, last: saved[saved.length - 1] };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("a login typed into the headers of an HTTP step", () => {
  it("is sent, but is not in the result that is shown or saved", async () => {
    const { fetched, saved, shown, last } = await runSteps([
      {
        id: "update", type: "http", title: "Update", method: "GET", url: "https://status.example.test/update",
        headers: [{ key: "Authorization", value: `Bearer ${login}` }, { key: "X-Api-Key", value: login }, { key: "X-Region", value: "eu-west" }],
      },
    ], () => `Received ${login}`);

    expect(new Headers(fetched.mock.calls[0][1]?.headers).get("authorization")).toBe(`Bearer ${login}`);
    expect(last.status).toBe("completed");
    const headers = [{ key: "Authorization", value: "[hidden]" }, { key: "X-Api-Key", value: "[hidden]" }, { key: "X-Region", value: "eu-west" }];
    expect(last.steps[0].input).toMatchObject({ headers, headersTemplate: headers });
    expect(last.steps[0].output).toContain("Received [hidden]");
    expect(shown.length).toBeGreaterThan(0);
    expect(JSON.stringify([saved, shown])).not.toContain(login);
  });

  it("still reaches a later step that uses the answer", async () => {
    const { fetched, last } = await runSteps([
      { id: "first", type: "http", title: "First", method: "GET", url: "https://status.example.test/first", headers: [{ key: "Authorization", value: `Bearer ${login}` }] },
      { id: "second", type: "http", title: "Second", method: "POST", url: "https://status.example.test/second", body: "${steps.0.output}" },
    ], () => login);

    expect(last.status).toBe("completed");
    expect(String(fetched.mock.calls[1][1]?.body)).toContain(login);
    expect(JSON.stringify(last)).not.toContain(login);
  });

  it("is hidden in a run that an older version saved", () => {
    const old = runWith(
      { actionType: "http", headers: [{ key: "Authorization", value: "Basic YWRtaW46cGFzcy00NzEx" }], headersTemplate: [{ key: "Authorization", value: "Basic YWRtaW46cGFzcy00NzEx" }] },
      { output: "Hello admin:pass-4711", error: "pass-4711 is old" },
    );
    const run = parseExecutionSnapshot(JSON.stringify(old));

    expect(run?.steps[0]).toMatchObject({ output: "Hello [hidden]", error: "[hidden] is old", status: "completed" });
    expect(JSON.stringify(run)).not.toMatch(/YWRtaW46|pass-4711/);
    expect(withoutTypedLogins(run as RunbookExecutionRecord)).toEqual(run);
  });

  it.each([
    ["Authorization", `Bearer ${login}`, "[hidden]"],
    ["authorization", login, "[hidden]"],
    ["Proxy-Authorization", `Basic ${login}`, "[hidden]"],
    ["Cookie", `sid=${login}`, "[hidden]"],
    ["X-Auth-Token", login, "[hidden]"],
    ["X-Forward", `Bearer ${login}`, "[hidden]"],
    ["Authorization", `Bearer ${login}{{params.end}}`, "[hidden]"],
    ["Authorization", "Bearer {{globals.token}}", "Bearer {{globals.token}}"],
    ["Authorization", "Bearer [secure-global:token]", "Bearer [secure-global:token]"],
    ["Authorization", "[secure:user]:[secure:password]", "[secure:user]:[secure:password]"],
    ["Content-Type", "application/json", "application/json"],
    ["X-Request-Id", "check-42", "check-42"],
  ])("shows %s: %s as %s", (key, value, expected) => {
    const run = withoutTypedLogins(runWith({ headers: [{ key, value }], headersTemplate: [{ key, value }] }));
    expect(run.steps[0].input).toEqual({ headers: [{ key, value: expected }], headersTemplate: [{ key, value: expected }] });
  });

  it("keeps the parameter values, so the run can be started again with them", () => {
    const run = withoutTypedLogins({ ...runWith({ headers: [{ key: "Authorization", value: `Bearer ${login}` }] }), parameterValues: { token: login } });
    expect(run.parameterValues).toEqual({ token: login });
  });
});
