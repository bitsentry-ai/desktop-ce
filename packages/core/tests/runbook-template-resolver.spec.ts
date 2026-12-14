import { expect, it } from "vitest";
import { TemplateResolver } from "../src/features/runbooks/resolver";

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
  ).toBe("systemctl status 'nginx; rm -rf /'");

  expect(
    resolver.resolveRequired('ssh -- "{{host}}" "df -h"', { shellQuote: true }),
  ).toBe('ssh -- ""\'$(whoami)\'"" "df -h"');

  expect(
    resolver.resolveRequired("echo 'hello {{msg}}'", { shellQuote: true }),
  ).toBe("echo 'hello O'\"'\"'Brien'");

  expect(
    resolver.resolveRequired("ls {{flags}}", { shellQuote: true }),
  ).toBe("ls -la /var/log");

  const nestedResolved = resolver.resolveRequired("echo {{nested}}", { shellQuote: true });
  expect(nestedResolved).toBe("echo '${globals.secret}'");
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
  ).toBe("# don't restart\nsystemctl status 'nginx; id'");

  expect(
    resolver.resolveRequired('echo "$(printf "%s" {{x}})"', {
      shellQuote: true,
      shellPlatform: "posix",
    }),
  ).toBe('echo "$(printf "%s" \'$(id)\')"');

  expect(
    resolver.resolveRequired('echo "`printf %s {{x}}`"', {
      shellQuote: true,
      shellPlatform: "posix",
    }),
  ).toBe('echo "`printf %s \'$(id)\'`"');

  expect(
    resolver.resolveRequired("cat <<EOF\n{{x}}\nEOF", {
      shellQuote: true,
      shellPlatform: "posix",
    }),
  ).toBe("cat <<EOF\n\\$(id)\nEOF");

  expect(
    resolver.resolveRequired('echo "path\\{{name}}"', {
      shellQuote: true,
      shellPlatform: "posix",
    }),
  ).toBe('echo "path\\\\"\'foo; id\'""');

  expect(
    resolver.resolveRequired("echo {{unclosed ${params.svc}", {
      shellQuote: true,
      shellPlatform: "posix",
    }),
  ).toBe("echo {{unclosed 'nginx; id'");

  expect(
    resolver.resolveRequired("echo {{svc}}", {
      shellQuote: true,
      shellPlatform: "win32",
    }),
  ).toBe('echo "nginx; id"');
});
