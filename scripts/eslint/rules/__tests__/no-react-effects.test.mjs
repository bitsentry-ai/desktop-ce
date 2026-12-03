import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ESLint, RuleTester } from "eslint";
import tseslint from "typescript-eslint";
import { noReactEffectsRule } from "../no-react-effects.mjs";

RuleTester.describe = describe;
RuleTester.it = it;

const tester = new RuleTester({ languageOptions: { parser: tseslint.parser } });
const hooks = ["useEffect", "useLayoutEffect", "useInsertionEffect", "useEffectEvent"];

tester.run("no-react-effects", noReactEffectsRule, {
  valid: [
    "import * as React from 'react'; React.useSyncExternalStore(subscribe, read);",
    "import { useState as state } from 'react'; state(false);",
    "import { useEffect } from 'other'; useEffect();",
    "function useEffect() {} useEffect();",
    "import React = require('other'); React.useEffect();",
    "function inspect(React) { return React.useEffect; }",
  ],
  invalid: hooks.flatMap((hook) => [
    `import { ${hook} } from "react"; ${hook}(() => {});`,
    `import { ${hook} as x } from "react"; x(() => {});`,
    `import React from "react"; React.${hook}(() => {});`,
    `import * as R from "react"; R["${hook}"](() => {});`,
    `import R = require("react"); R.${hook}(() => {});`,
    `const R = await import("react"); R.${hook}(() => {});`,
    `React.${hook}(() => {});`,
    `${hook}(() => {});`,
    `import React from "react"; const R = React; R.${hook}(() => {});`,
    `import R from "react"; const { ${hook}: x } = R;`,
    `const { ${hook}: x } = require("react");`,
    `export { ${hook} as x } from "react";`,
  ].map((code) => ({ code, errors: [{ messageId: "banned" }] }))),
});

it("enforces the ban across React source and test files", async () => {
  const eslint = new ESLint();
  for (const path of ["packages/components/src/Widget.jsx", "packages/components/src/Widget.tsx", "packages/i18n/src/sample.ts", "apps/desktop/src/__tests__/sample.spec.tsx"]) {
    const [result] = await eslint.lintText('import { useEffect as x } from "react"; x(() => {});', { filePath: path });
    assert.ok(result.messages.some(({ ruleId, severity }) => ruleId === "local/no-react-effects" && severity === 2), path);
  }
});
