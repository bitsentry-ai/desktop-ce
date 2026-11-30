import { describe, it } from "node:test";
import { RuleTester } from "eslint";
import tseslint from "typescript-eslint";
import { noExportedStringUnionsRule } from "../no-exported-string-unions.mjs";

RuleTester.describe = describe;
RuleTester.it = it;

const ruleTester = new RuleTester({ languageOptions: { parser: tseslint.parser } });

ruleTester.run("no-exported-string-unions", noExportedStringUnionsRule, {
  valid: [
    "type Mode = 'dry' | 'live';",
    "export type Value = 'fixed' | number;",
    "export type Mode = `run-${string}` | 'dry';",
    "export type Only = 'one';",
  ],
  invalid: [
    {
      code: "export type Mode = 'dry' | 'live';",
      errors: [{ messageId: "stringUnion", data: { name: "Mode" } }],
    },
    {
      code: "export type Mode = 'dry' | ('live' | 'paused');",
      errors: [{ messageId: "stringUnion", data: { name: "Mode" } }],
    },
  ],
});
