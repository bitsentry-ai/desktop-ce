import { describe, it } from "node:test";
import { RuleTester } from "eslint";
import tseslint from "typescript-eslint";
import { noExportedFunctionExpressionsRule } from "../no-exported-function-expressions.mjs";

RuleTester.describe = describe;
RuleTester.it = it;

const ruleTester = new RuleTester({ languageOptions: { parser: tseslint.parser } });

ruleTester.run("no-exported-function-expressions", noExportedFunctionExpressionsRule, {
  valid: [
    "const local = () => 1;",
    "export const handler: Handler = () => response;",
    "export const Component = memo(() => view);",
    "export function handler() { return response; }",
  ],
  invalid: [
    {
      code: "export const handler = async () => response;",
      errors: [{ messageId: "declaration", data: { name: "handler" } }],
    },
    {
      code: "export const load = function () { return response; };",
      errors: [{ messageId: "declaration", data: { name: "load" } }],
    },
  ],
});
