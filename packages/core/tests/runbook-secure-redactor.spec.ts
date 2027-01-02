import { SecureRedactor } from "../src/features/runbooks/redactor";
import { expect, it } from "vitest";

it("redacts plain objects with an own constructor key", () => {
  const redactor = new SecureRedactor([{ key: "token", value: "s3cr3t-value" }]);

  expect(redactor.redact({ constructor: "nginx", output: "token=s3cr3t-value" })).toEqual({
    constructor: "nginx",
    output: "token=[secure:token]",
  });
});

it("keeps class instances opaque and redacts null-prototype objects", () => {
  const redactor = new SecureRedactor([{ key: "token", value: "s3cr3t-value" }]);
  class Output { output = "token=s3cr3t-value"; }
  const instance = new Output();
  expect(redactor.redact(instance)).toBe(instance);

  const nullPrototype: Record<string, string> = Object.create(null);
  nullPrototype.output = "token=s3cr3t-value";
  expect(redactor.redact(nullPrototype)).toEqual({ output: "token=[secure:token]" });
});

it("redacts secure values across nested runbook output", () => {
const redactor = new SecureRedactor([
  {
    key: "api_token",
    value: "token-123",
    derivedValues: ["token%2D123"],
  },
  {
    key: "webhook",
    namespace: "globals",
    value: "https://hooks.example/secret",
  },
]);

expect(
  redactor.redactString("Authorization: Bearer token-123"),
  "exact secret value should be redacted in strings",
).toBe("Authorization: Bearer [secure:api_token]");

expect(
  redactor.redactString("encoded=token%2D123"),
  "derived secret value should be redacted in strings",
).toBe("encoded=[secure:api_token]");

expect(
  redactor.redact({
    input: {
      command: "curl -H 'Authorization: token-123'",
      url: "https://hooks.example/secret",
    },
    metadata: {
      auth: "token-123",
      nested: {
        webhook: "https://hooks.example/secret",
      },
    },
    structuredOutput: {
      token: "token-123",
      list: ["safe", "token-123"],
    },
  }),
  "recursive redaction should cover input, metadata, structuredOutput, arrays, and objects",
).toEqual({
  input: {
    command: "curl -H 'Authorization: [secure:api_token]'",
    url: "[secure-global:webhook]",
  },
  metadata: {
    auth: "[secure:api_token]",
    nested: {
      webhook: "[secure-global:webhook]",
    },
  },
  structuredOutput: {
    token: "[secure:api_token]",
    list: ["safe", "[secure:api_token]"],
  },
});

const shared = {
  token: "token-123",
};
expect(
  redactor.redact({
    first: shared,
    second: shared,
  }),
  "recursive redaction should handle shared object references without leaking",
).toEqual({
  first: {
    token: "[secure:api_token]",
  },
  second: {
    token: "[secure:api_token]",
  },
});

const emptySecretRedactor = new SecureRedactor([
  {
    key: "empty",
    value: "",
  },
]);
expect(emptySecretRedactor.redactString("abc")).toBe("abc");
});
