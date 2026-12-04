import { describe, it } from "node:test";
import { RuleTester } from "eslint";
import tseslint from "typescript-eslint";
import { noMultilineTernaryRule } from "../no-multiline-ternary.mjs";

RuleTester.describe = describe;
RuleTester.it = it;

const ruleTester = new RuleTester({
  languageOptions: { parser: tseslint.parser, parserOptions: { ecmaFeatures: { jsx: true } } },
});

ruleTester.run("no-multiline-ternary", noMultilineTernaryRule, {
  valid: ["const value = ready ? 'yes' : 'no';"],
  invalid: [
    {
      code: "const value = ready\n  ? 'yes'\n  : 'no';",
      errors: [{ messageId: "multiline" }],
    },
    {
      code: "const view = <div>{ready\n  ? <A />\n  : <B />}</div>;",
      errors: [{ messageId: "multiline" }],
    },
  ],
});
