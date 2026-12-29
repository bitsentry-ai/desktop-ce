import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RunbookExecutionService } from "../src/features/runbooks/desktop-runbook-execution.service";
import type { RunbookActionRecord } from "../src/features/runbooks/desktop-runbook.types";
import { resolveRequiredRunbookTemplate } from "../src/features/runbooks/resolver";

const PAYLOAD = 'x", "admin": true, "y": "';

/** Runs one HTTP or connector step and returns what it sent and the step as a person sees it. */
async function send(action: Partial<RunbookActionRecord>, parameterValues: Record<string, string>, secure = false) {
  const fetchMock = vi.fn((_url: string, _init: { body?: string }) => Promise.resolve(new Response("ok")));
  vi.stubGlobal("fetch", fetchMock);
  const executeAction = vi.fn((_request: { auth: unknown; input: unknown }) => Promise.resolve({ ok: true, status: 200, data: {}, summary: "ok" }));
  const parameters = Object.keys(parameterValues).map((key) => ({ id: key, key, secure }));
  const runbook = {
    id: randomUUID(),
    title: "Send",
    description: "",
    revisionNumber: 1,
    actions: [{ id: "step", title: "Step", type: "http", method: "POST", url: "https://example.test", parameters, ...action }],
  };
  const resultStore = {
    createRunbookResultSession: async () => {},
    applyExecutionSnapshotEvent: async () => "accepted",
    completeExecutionControl: async () => {},
    touchExecutionHeartbeat: async () => {},
    isExecutionCancellationRequested: async () => false,
  };
  const service = new RunbookExecutionService(
    { getRunbookOrThrow: async () => runbook } as never,
    { loadResolvedGlobals: async () => ({ definitions: [], values: {} }) } as never,
    {} as never, {} as never, resultStore as never, () => null, { edition: "ce" }, undefined as never, { executeAction } as never,
  );
  const finished = new Promise<string>((resolve) => {
    service.subscribe(({ execution }) => {
      if (execution.status !== "running") resolve(JSON.stringify(execution));
    });
  });
  await service.start(runbook.id, { parameterValues });
  const shown = await finished;
  await service.destroy();
  return { body: fetchMock.mock.calls[0]?.[1].body, sent: fetchMock.mock.calls.length, connector: executeAction.mock.calls[0]?.[0], shown };
}

afterEach(() => { vi.unstubAllGlobals(); });

describe("values in a JSON request body", () => {
  it.each([
    ["quotes", PAYLOAD],
    ["a backslash", "C:\\dir\\"],
    ["a line break and a tab", "one\ntwo\t"],
    ["a quote after a backslash", '\\", "admin": true, "y": "'],
  ])("keeps %s inside their string", async (_name, x) => {
    const { body } = await send({ body: '{"note": "a \\"b\\" {{x}}", "list": ["${params.x}"]}' }, { x });
    expect(JSON.parse(body ?? "")).toEqual({ note: `a "b" ${x}`, list: [x] });
  });

  it.each([["42", 42], ["-1.5e3", -1500], ["true", true], ["null", null], [" 7\n", 7]])("sends %j outside quotes", async (x, expected) => {
    const { body } = await send({ body: '{"value": {{x}}, "end": "{{x}}"}' }, { x });
    expect(JSON.parse(body ?? "")).toEqual({ value: expected, end: x });
  });

  it.each(['{"admin": true}', "[1]", "web-01", '"web-01"', '1, "admin": true', "01", ""])("refuses %j outside quotes and sends nothing", async (x) => {
    const { sent, shown } = await send({ body: '{"value": {{x}}}' }, { x });
    expect(sent).toBe(0);
    expect(shown).toContain("The value for params.x must be a JSON number, true, false or null");
  });

  it.each([PAYLOAD, "42", 42, false, null, { host: PAYLOAD }, [PAYLOAD, 1]])("sends the structured step output %j outside quotes as JSON", (name) => {
    const steps = [{ order: 0, status: "completed", structuredOutput: { name } }];
    const body = resolveRequiredRunbookTemplate('{"name": ${steps.0.structuredOutput.name}, "end": 1}', { steps }, { jsonBody: true });
    expect(JSON.parse(body)).toEqual({ name, end: 1 });
  });

  it("refuses the text output of a step outside quotes", () => {
    const steps = [{ order: 0, status: "completed", output: '{"admin": true}' }];
    expect(() => resolveRequiredRunbookTemplate('{"name": ${steps.0.output}}', { steps }, { jsonBody: true })).toThrow("must be a JSON number");
  });

  it("refuses a value right after a backslash", async () => {
    const { sent, shown } = await send({ body: String.raw`{"path": "C:\{{x}}"}` }, { x: PAYLOAD });
    expect(sent).toBe(0);
    expect(shown).toContain("The value for params.x cannot directly follow a");
  });

  it("follows the content type when the body does not start like JSON", async () => {
    const { body } = await send({ headers: [{ key: "content-type", value: "application/vnd.api+json; charset=utf-8" }], body: '"{{x}}"' }, { x: PAYLOAD });
    expect(JSON.parse(body ?? "")).toBe(PAYLOAD);
  });

  it.each(["true", "false", "null"])("keeps a value inside its field in a list that starts with %s", async (first) => {
    const { body } = await send({ body: `[${first}, {"name": "{{x}}"}]` }, { x: PAYLOAD });
    expect(JSON.parse(body ?? "")).toEqual([JSON.parse(first), { name: PAYLOAD }]);
  });

  it.each(["Host {{x}} is down", "[ALERT] Host {{x}} is down", "[null] Host {{x}} is down", "[{{x}}] Host {{x}} is down", "[1/3] {{x}} is down", "[{{x}}] {{x}}", "[{{x}}][{{x}}] Host is down", "[{{x}}] $5 over budget", '[{{x}}] Host "{{x}}" is down', '{{x}}: "{{x}}"', "name={{x}}"])("leaves the text body %j unchanged", async (template) => {
    const { body } = await send({ body: template }, { x: PAYLOAD });
    expect(body).toBe(template.replaceAll("{{x}}", PAYLOAD));
  });

  it.each(['["{{x}}"]', '{"name": "{{x}}"}', '{"name": "{{x}}"}\n{"name": "{{x}}"}'])("keeps a value inside its string in %j that is sent as plain text", async (template) => {
    const { body } = await send({ headers: [{ key: "Content-Type", value: "text/plain" }], body: template }, { x: PAYLOAD });
    expect(body).toBe(template.replaceAll("{{x}}", JSON.stringify(PAYLOAD).slice(1, -1)));
  });

  it.each(['{"name": "{{x}}",}', '[true, {"name": "{{x}}"},]', '{"name": "{{x}}"}\n{"name": "{{x}}"}'])("keeps a value inside its string in the broken JSON or JSON lines %j", async (template) => {
    const { body } = await send({ body: template }, { x: PAYLOAD });
    expect(body).toBe(template.replaceAll("{{x}}", JSON.stringify(PAYLOAD).slice(1, -1)));
  });

  it("leaves a text body with quotes in its brackets unchanged when the content type is not JSON", async () => {
    const { body } = await send({ headers: [{ key: "Content-Type", value: "text/plain" }], body: '[{{x}} "{{x}}"] down' }, { x: PAYLOAD });
    expect(body).toBe(`[${PAYLOAD} "${PAYLOAD}"] down`);
  });

  it("sends a value that is the whole body as it is", async () => {
    const x = '{"a": [1, "two"]}';
    const { body } = await send({ headers: [{ key: "Content-Type", value: "application/json" }], body: " {{x}}\n" }, { x });
    expect(body).toBe(` ${x}\n`);
  });

  it("inserts a value as it is when the author marked it raw", async () => {
    const { body } = await send({ body: '{"value": {{x}}}', parameters: [{ id: "x", key: "x", raw: true }] }, { x: '{"a": 1}' });
    expect(body).toBe('{"value": {"a": 1}}');
  });

  it("hides a secret with quotes in the shown body", async () => {
    const { body, shown } = await send({ body: '{"token": "{{x}}"}' }, { x: 'demo"secret\\1' }, true);
    expect(JSON.parse(body ?? "")).toEqual({ token: 'demo"secret\\1' });
    expect(shown).toContain("[secure:x]");
    expect(shown).not.toMatch(/demo|secret\\/);
  });

  it("hides a secret number with a line break in the shown body", async () => {
    const { body, shown } = await send({ body: '{"pin": {{x}}}' }, { x: "8675309\n" }, true);
    expect(JSON.parse(body ?? "")).toEqual({ pin: 8675309 });
    expect(shown).not.toContain("8675309");
  });
});

describe("values in connector input and login", () => {
  const step = { type: "connector", connectorId: "demo", connectorActionId: "run", connectorInput: "{}", connectorAuth: "{}" } as const;
  const fields = [["connectorInput", "input"], ["connectorAuth", "auth"]] as const;

  it.each(fields)("keeps a value inside its field in %s", async (field, sentAs) => {
    const { connector } = await send({ ...step, [field]: '{"a": "{{x}}"}' }, { x: PAYLOAD });
    expect(connector?.[sentAs]).toEqual({ a: PAYLOAD });
  });

  it.each(fields)("refuses a value that adds a field to %s and runs nothing", async (field) => {
    const { connector, shown } = await send({ ...step, [field]: '{"a": {{x}}}' }, { x: '1, "admin": true' });
    expect(connector).toBeUndefined();
    expect(shown).toContain("The value for params.x must be a JSON number, true, false or null");
  });

  it.each(["123456", "8675309\n", "1.50e3", "12345678901234567890"])("hides the secret number %j in the shown input", async (x) => {
    const pin = Number(x);
    const { connector, shown } = await send({ ...step, connectorInput: '{"list": [{"pin": {{x}}}, -{{x}}, 7]}' }, { x }, true);
    expect(connector?.input).toEqual({ list: [{ pin }, -pin, 7] });
    expect(shown).toContain('"connectorInput":{"list":[{"pin":"[secure:x]"},"[secure:x]",7]}');
  });
});
