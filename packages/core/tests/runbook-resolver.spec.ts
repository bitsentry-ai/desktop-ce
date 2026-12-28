import {
  resolveRequiredRunbookTemplate,
  TemplateResolutionError,
  TemplateResolver,
} from "../src/features/runbooks/resolver";
import { expect, it } from "vitest";

it("resolves legacy, runtime, and secure template references", () => {
const legacy = resolveRequiredRunbookTemplate("psql -h {{ db_host }}", {
  parameterDefinitions: [
    {
      key: "db_host",
      defaultValue: "localhost",
      required: true,
    },
  ],
});
expect(legacy, "legacy default should resolve").toBe("psql -h localhost");

const params = new TemplateResolver({
  params: {
    service: "api",
  },
}).resolveRequired("restart ${params.service}");
expect(params, "runtime param should resolve").toBe("restart api");

const globals = new TemplateResolver({
  globals: {
    env: "production",
  },
}).resolveRequired("target ${globals.env}");
expect(globals, "global value should resolve").toBe("target production");

const steps = new TemplateResolver({
  steps: [
    {
      actionId: "second",
      order: 2,
      status: "completed",
      output: "second-output",
    },
    {
      actionId: "first",
      order: 1,
      status: "completed",
      output: "first-output",
      structuredOutput: {
        active: 47,
        nested: {
          traceId: "trace-123",
        },
      },
    },
  ],
});
expect(
  steps.resolveRequired("previous ${steps.0.output}"),
  "step output should resolve by runbook order",
).toBe("previous first-output");
expect(
  steps.resolveRequired("active=${steps.0.structuredOutput.active}"),
  "nested structured output should resolve",
).toBe("active=47");
expect(
  steps.resolveRequired("trace=${steps.0.structuredOutput.nested.traceId}"),
  "deep structured output should resolve",
).toBe("trace=trace-123");

const resolveMissing = () => steps.resolveRequired("missing=${steps.0.structuredOutput.missing}");
expect(resolveMissing).toThrow(TemplateResolutionError);
expect(resolveMissing).toThrow(expect.objectContaining({ missing: ["steps.0.structuredOutput.missing"] }));

const secureParam = new TemplateResolver({
  params: {
    api_token: "token-123",
  },
  parameterDefinitions: [
    {
      key: "api_token",
      secure: true,
    },
  ],
}).resolve("token=${params.api_token}", { secureValueMode: "placeholder" });
expect(
  secureParam.value,
  "secure param should become a placeholder for LLM-safe resolution",
).toBe("token=[secure:api_token]");
expect(
  secureParam.secureReferences,
  "secure param reference should be tracked",
).toContain("params.api_token");

const secureGlobal = new TemplateResolver({
  globals: {
    webhook: "https://hooks.example/secret",
  },
  globalDefinitions: [
    {
      key: "webhook",
      secure: true,
    },
  ],
}).resolve("url=${globals.webhook}", { secureValueMode: "placeholder" });
expect(secureGlobal.value).toBe("url=[secure-global:webhook]");
});
