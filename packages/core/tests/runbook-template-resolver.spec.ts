import { expect, it } from "vitest";
import { ShellParameterRefusal, TemplateResolver, type TemplateResolutionOptions } from "../src/features/runbooks/resolver";

it("keeps Go template keywords literal unless they are declared parameters", () => {
  const command =
    "docker inspect --format '{{.Name}} {{with .State.Health}}{{.Status}}{{else}}none{{end}}' app";
  expect(new TemplateResolver({}).resolve(command)).toMatchObject({
    value: command,
    ok: true,
    missing: [],
  });
  expect(
    new TemplateResolver({ params: { end: "2026-10-14" } }).resolveRequired(
      "report --until {{end}}",
    ),
  ).toBe("report --until 2026-10-14");
});

it("shell-quotes parameters in shell context unless explicitly marked raw", () => {
  const resolver = new TemplateResolver({
    params: {
      service: "nginx; rm -rf /",
      host: "$(whoami)",
      msg: "O'Brien",
      flags: "-la /var/log",
      nested: "${globals.secret}",
    },
    globals: {
      secret: "TOP_SECRET_VALUE",
    },
    parameterDefinitions: [
      { key: "service" },
      { key: "host" },
      { key: "msg" },
      { key: "flags", raw: true },
      { key: "nested" },
    ],
  });

  expect(
    resolver.resolveRequired("systemctl status {{service}}", { shellQuote: true }),
  ).toBe(`__bs_p1='nginx; rm -rf /'\nsystemctl status "\${__bs_p1}"`);

  expect(
    resolver.resolveRequired('ssh -- "{{host}}" "df -h"', { shellQuote: true }),
  ).toBe(`__bs_p1='$(whoami)'\nssh -- "\${__bs_p1}" "df -h"`);

  expect(
    resolver.resolveRequired("echo 'hello {{msg}}'", { shellQuote: true }),
  ).toBe(`__bs_p1='O'"'"'Brien'\necho 'hello '"\${__bs_p1}"''`);

  expect(
    resolver.resolveRequired("ls {{flags}}", { shellQuote: true }),
  ).toBe("ls -la /var/log");

  const nestedResolved = resolver.resolveRequired("echo {{nested}}", { shellQuote: true });
  expect(nestedResolved).toBe(`__bs_p1='\${globals.secret}'\necho "\${__bs_p1}"`);
  expect(nestedResolved).not.toContain("TOP_SECRET_VALUE");
});

it("handles shell comments, command substitutions, heredocs, escapes, unmatched braces, and Windows quoting safely", () => {
  const resolver = new TemplateResolver({
    params: {
      svc: "nginx; id",
      x: "$(id)",
      name: "foo; id",
    },
  });

  expect(
    resolver.resolveRequired("# don't restart\nsystemctl status {{svc}}", {
      shellQuote: true,
      shellPlatform: "posix",
    }),
  ).toBe(`__bs_p1='nginx; id'\n# don't restart\nsystemctl status "\${__bs_p1}"`);

  expect(
    resolver.resolveRequired('echo "$(printf "%s" {{x}})"', {
      shellQuote: true,
      shellPlatform: "posix",
    }),
  ).toBe(`__bs_p1='$(id)'\necho "$(printf "%s" "\${__bs_p1}")"`);

  expect(() =>
    resolver.resolveRequired('echo "`printf %s {{x}}`"', {
      shellQuote: true,
      shellPlatform: "posix",
    }),
  ).toThrow("inside backticks");

  expect(
    resolver.resolveRequired("cat <<EOF\n{{x}}\nEOF", {
      shellQuote: true,
      shellPlatform: "posix",
    }),
  ).toBe(`__bs_p1='$(id)'\ncat <<EOF\n\${__bs_p1}\nEOF`);

  expect(
    resolver.resolveRequired('echo "path\\{{name}}"', {
      shellQuote: true,
      shellPlatform: "posix",
    }),
  ).toBe(`__bs_p1='foo; id'\necho "path\\\\\${__bs_p1}"`);

  expect(
    resolver.resolveRequired("echo {{unclosed ${params.svc}", {
      shellQuote: true,
      shellPlatform: "posix",
    }),
  ).toBe(`__bs_p1='nginx; id'\necho {{unclosed "\${__bs_p1}"`);

  expect(
    resolver.resolveRequired("echo {{svc}}", {
      shellQuote: true,
      shellPlatform: "win32",
    }),
  ).toBe('echo "nginx; id"');
});

it("expands globals inside author-defined parameter defaultValue when runtime value is omitted", () => {
  const resolver = new TemplateResolver({
    globals: {
      HOST: "prod.example.com; id",
      SECRET_TOKEN: "s3cr3t-token",
      INDIRECT: "${globals.SECRET_TOKEN} {{host}}",
    },
    globalDefinitions: [
      { key: "HOST", secure: false },
      { key: "SECRET_TOKEN", secure: true },
      { key: "INDIRECT", secure: false },
    ],
    parameterDefinitions: [
      { key: "host", defaultValue: "${globals.HOST}" },
      { key: "token", defaultValue: "Bearer ${globals.SECRET_TOKEN}" },
      { key: "missingHost", defaultValue: "${globals.UNSET_HOST}" },
      { key: "indirect", defaultValue: "${globals.INDIRECT}" },
    ],
  });

  const rawResult = resolver.resolve("ssh {{host}} restart", {
    shellQuote: true,
    shellPlatform: "posix",
  });
  expect(rawResult).toMatchObject({
    value: `__bs_p1='prod.example.com; id'\nssh "\${__bs_p1}" restart`,
    ok: true,
    missing: [],
    references: ["params.host", "globals.HOST"],
    secureReferences: [],
  });

  const contextSyntaxResult = resolver.resolve("ssh ${params.host} restart");
  expect(contextSyntaxResult).toMatchObject({
    value: "ssh prod.example.com; id restart",
    ok: true,
    missing: [],
    references: ["params.host", "globals.HOST"],
    secureReferences: [],
  });

  const secureRaw = resolver.resolve("curl -H {{token}} https://api.example", {
    secureValueMode: "raw",
  });
  expect(secureRaw).toMatchObject({
    value: "curl -H Bearer s3cr3t-token https://api.example",
    ok: true,
    missing: [],
    references: ["params.token", "globals.SECRET_TOKEN"],
    secureReferences: ["globals.SECRET_TOKEN"],
  });

  const securePlaceholder = resolver.resolve("curl -H {{token}} https://api.example", {
    secureValueMode: "placeholder",
    shellQuote: true,
    shellPlatform: "posix",
  });
  expect(securePlaceholder).toMatchObject({
    value: "curl -H Bearer [secure-global:SECRET_TOKEN] https://api.example",
    ok: true,
    missing: [],
    references: ["params.token", "globals.SECRET_TOKEN"],
    secureReferences: ["globals.SECRET_TOKEN"],
  });

  const missingPreserved = resolver.resolve("ssh {{missingHost}} restart", {
    preserveMissing: true,
  });
  expect(missingPreserved).toMatchObject({
    value: "ssh ${globals.UNSET_HOST} restart",
    ok: false,
    missing: ["globals.UNSET_HOST"],
    references: ["params.missingHost", "globals.UNSET_HOST"],
  });

  const missingStripped = resolver.resolve("ssh {{missingHost}} restart", {
    preserveMissing: false,
  });
  expect(missingStripped).toMatchObject({
    value: "ssh  restart",
    ok: false,
    missing: ["globals.UNSET_HOST"],
  });

  const nonRecursive = resolver.resolve("echo {{indirect}}");
  expect(nonRecursive).toMatchObject({
    value: "echo ${globals.SECRET_TOKEN} {{host}}",
    ok: true,
    missing: [],
    references: ["params.indirect", "globals.INDIRECT"],
    secureReferences: [],
  });
});

it("keeps runtime-supplied parameter values literal while allowing verbatim author defaults from run dialogs", () => {
  const resolver = new TemplateResolver({
    params: {
      note: "${globals.N}",
      host: "${globals.HOST}",
      injected: "${globals.N}",
    },
    globals: {
      N: "expanded-secret",
      HOST: "prod.example.com",
      PORT: "8443",
      RAW_FLAGS: "-la /var/log",
    },
    globalDefinitions: [
      { key: "N", secure: true },
      { key: "HOST", secure: false },
      { key: "PORT", secure: false },
      { key: "RAW_FLAGS", secure: false, raw: true },
    ],
    parameterDefinitions: [
      { key: "note" },
      { key: "host", defaultValue: "${globals.HOST}" },
      { key: "injected", defaultValue: "${globals.HOST}" },
      { key: "endpoint", defaultValue: "https://${ globals.HOST }:${globals.PORT}" },
      { key: "rawParam", defaultValue: "${globals.RAW_FLAGS}", raw: true },
      { key: "quotedRawGlobal", defaultValue: "${globals.RAW_FLAGS}" },
      { key: "malformed", defaultValue: "${globals.}" },
    ],
  });

  const result = resolver.resolve("echo ${params.note} {{host}} {{injected}}", {
    shellQuote: true,
    shellPlatform: "posix",
  });
  expect(result).toMatchObject({
    value: [
      "__bs_p1='${globals.N}'",
      "__bs_p2='prod.example.com'",
      "__bs_p3='${globals.N}'",
      'echo "${__bs_p1}" "${__bs_p2}" "${__bs_p3}"',
    ].join("\n"),
    ok: true,
    missing: [],
    references: ["params.note", "params.host", "globals.HOST", "params.injected"],
    secureReferences: [],
  });

  expect(
    resolver.resolve("curl {{endpoint}} && ls {{rawParam}} && ls {{quotedRawGlobal}}", {
      shellQuote: true,
      shellPlatform: "posix",
    }),
  ).toMatchObject({
    value: [
      "__bs_p1='https://prod.example.com:8443'",
      "__bs_p2='-la /var/log'",
      'curl "${__bs_p1}" && ls -la /var/log && ls "${__bs_p2}"',
    ].join("\n"),
    ok: true,
    missing: [],
    references: [
      "params.endpoint",
      "globals.HOST",
      "globals.PORT",
      "params.rawParam",
      "globals.RAW_FLAGS",
      "params.quotedRawGlobal",
    ],
  });

  expect(resolver.resolve("echo {{malformed}}")).toMatchObject({
    value: "echo ${globals.}",
    ok: false,
    missing: ["globals."],
  });
});

it.each<[string, string, TemplateResolutionOptions]>([
  ["a prompt", "{{x}} ", {}],
  ["the shown copy of a command", "echo {{hidden}}; ", { shellQuote: true, shellPlatform: "posix", secureValueMode: "placeholder" }],
])("refuses %s that grows too large with its values filled in", (_, use, options) => {
  const x = "a".repeat(1_000_000);
  const resolver = new TemplateResolver({
    params: { x },
    globals: { token: "secret" },
    parameterDefinitions: [{ key: "hidden", defaultValue: `${x}\${globals.token}` }],
    secureGlobals: ["token"],
  });
  expect(resolver.resolve(use.repeat(9), options).ok).toBe(true);
  expect(() => resolver.resolve(use.repeat(10), options)).toThrow(ShellParameterRefusal);
});

it("refuses a default value that grows too large with its globals filled in", () => {
  const resolver = new TemplateResolver({
    globals: { x: "a".repeat(100_000) },
    parameterDefinitions: [{ key: "all", defaultValue: "${globals.x}".repeat(6000) }],
  });
  expect(() => resolver.resolve("{{all}}")).toThrow(ShellParameterRefusal);
});

it.each<[string, TemplateResolutionOptions]>([
  ["a prompt", {}],
  ["a JSON body", { jsonBody: true }],
  ["a Windows command", { shellQuote: true, shellPlatform: "win32" }],
])("accepts %s with 9 MB of its own text", (_, options) => {
  const template = `{"hash":"((${"a".repeat(9_000_000)}))","b":"{{x}}"}`;
  expect(new TemplateResolver({ params: { x: "y" } }).resolve(template, options).ok).toBe(true);
});
