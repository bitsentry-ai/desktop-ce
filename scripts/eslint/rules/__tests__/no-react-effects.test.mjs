import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ESLint, RuleTester } from "eslint";
import tseslint from "typescript-eslint";
import { noReactEffectsRule } from "../no-react-effects.mjs";

RuleTester.describe = describe;
RuleTester.it = it;

const tester = new RuleTester({ languageOptions: { parser: tseslint.parser } });
const hooks = ["Effect", "LayoutEffect", "InsertionEffect", "EffectEvent"].map((suffix) => `use${suffix}`);

const invalid = (code, errors = 1) => ({ code, errors: Array.from({ length: errors }, () => ({ messageId: "banned" })) });
const requireSource = (source) => `require("${source}")`;

tester.run("no-react-effects", noReactEffectsRule, {
  valid: [
    "import * as React from 'react'; React.useSyncExternalStore(subscribe, read);",
    "import React from 'react'; React.useState(false);",
    "import { useState as state } from 'react'; state(false);",
    "import { useMemo } from 'react'; useMemo(() => 1, []);",
    "import * as React from 'react'; type Callback = React.EffectCallback;",
    "import { default as R } from 'react'; R.useState(false);",
    "import type { EffectCallback } from 'react'; const callback: EffectCallback = () => {};",

    "const effect = { useEffect: 1 };",
    "function inspect(React) { return React.useState; }",
    "class Example extends React.Component { static getDerivedStateFromError() {} componentDidCatch() {} render() { return null; } }",
    "await import('other');",
    "const moduleName = 'other'; await import(moduleName);",
    "const moduleName = `other`; await import(moduleName);",
    "await import(`other`);",
  ],
  invalid: [
    ...hooks.flatMap((hook) => [
      invalid(`import { ${hook} } from "react"; ${hook}(() => {});`),
      invalid(`import { ${hook} as x } from "react"; x(() => {});`),
      invalid(`import { ${hook} } from "other"; ${hook}(() => {});`),
      invalid(`import ${hook} from "other"; ${hook}(() => {});`),
      invalid(`import React from "react"; React.${hook}(() => {});`),
      invalid(`import * as R from "react"; R["${hook}"](() => {});`),
      invalid("import * as R from 'react'; R[`" + hook + "`](() => {});"),
      invalid(`import R = ${requireSource("react")}; R.${hook}(() => {});`),
      invalid(`const R = await import("react"); R.${hook}(() => {});`, 2),
      invalid(`React.${hook}(() => {});`),
      invalid(`${hook}(() => {});`),
      invalid(`function ${hook}() {} ${hook}();`),
      invalid(`const ${hook} = () => {}; ${hook}();`),
      invalid(`function f(${hook}) { return ${hook}; }`),
      invalid(`class Example { ${hook}() {} }`),
      invalid(`class Example { ${hook} = () => {}; }`),
      invalid(`const { ${hook}: x } = value;`),
      invalid(`const { x: ${hook} } = value;`),
      invalid(`({ ${hook} } = value);`),
      invalid(`function f({ ${hook} } = value) {}`),
      invalid(`anything.${hook}(() => {});`),
      invalid(`anything["${hook}"](() => {});`),
      invalid(`(anything as unknown).${hook}(() => {});`),
      invalid(`(anything satisfies unknown).${hook}(() => {});`),
      invalid(`anything!.${hook}(() => {});`),
      invalid(`export { ${hook} as x } from "other";`),
      invalid(`export { x as ${hook} } from "other";`),
      invalid(`export { ${hook} as x };`),
      invalid(`import React from "react"; const R = React; R.${hook}(() => {});`, 2),
      invalid(`import React from "react"; const { ${hook}: x } = React;`, 2),
      invalid(`const { ${hook}: x } = ${requireSource("react")};`),
    ]),
    invalid("export * from 'react';"),
    invalid("export * as R from 'react';"),
    invalid("import('react').then((R) => R.useEffect);", 2),
    invalid(`import React = ${requireSource("other")}; React.useEffect();`),
    invalid("function inspect(React) { return React.useEffect; }"),
    invalid("import * as React from 'react'; (React as typeof React).useEffect(() => {});"),
    invalid("import * as React from 'react'; React!.useEffect(() => {});"),
    invalid("import * as R from 'react'; R.default.useEffect(() => {});"),
    invalid("import { default as R } from 'react'; R[key];"),
    invalid("export { default } from 'react';"),
    invalid("export { default as R } from 'react';"),
    invalid("const { 'useEffect': run } = R;"),
    invalid("const { ['useEffect']: run } = R;"),
    invalid("Reflect.get(R, 'useEffect');"),
    invalid("Reflect.get(R, `useEffect`);"),
    invalid("class Example { useCustomerEffect() {} }"),
    invalid("const example = { useCustomerEffect() {} };"),
    invalid("const example = { useCustomerEffectEvent: () => {} };"),
    invalid("import * as React from 'react'; React[key];"),
    invalid("import * as React from 'react'; const copy = { ...React };"),
    invalid("import * as React from 'react'; Object.assign({}, React);"),
    invalid("import * as React from 'react'; const copy = React;"),
    invalid("import * as React from 'react'; const { useState = fallback } = React;"),
    invalid("import * as React from 'react'; function f({ useState } = React) {}"),
    invalid("function useCustomerEffect() {}"),
    invalid("const useCustomerEffectEvent = () => {};"),
    invalid("import * as R from 'react'; const k = ['use', 'Effect'].join(''); R.default[k](() => {}, []);"),
    invalid("import * as R from 'react'; export const hooks = R.default;"),
    invalid("import * as R from 'react'; const k = ['use', 'Effect'].join(''); R.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE.H[k](() => {}, []);"),
    invalid("class Example { componentDidMount() {} componentDidUpdate() {} componentWillUnmount() {} }", 3),
    invalid("import React from 'react'; React.useImperativeHandle(ref, () => ({}));"),
    invalid("import { useIsomorphicLayoutEffect } from '@dnd-kit/react/hooks';"),
    invalid("import { useOnValueChange } from '@dnd-kit/react/hooks';"),
    invalid("const m = import('@dnd-kit/react/hooks'); const { useIsomorphicLayoutEffect: run } = use(m);", 2),
    invalid("const { useCustomerEffectEvent: run } = hooks;"),
    invalid("const { useOnValueChange: run } = hooks;"),
    invalid("Probe.prototype.componentDidMount = fn;"),
    invalid("class Probe { static { this.prototype.componentDidMount = fn; } }"),
    invalid("Object.defineProperty(Probe.prototype, 'componentDidMount', {});"),
    invalid("Object.defineProperty(Probe.prototype, key, {});"),
    invalid("Object.defineProperties(Probe.prototype, { componentDidMount: {} });"),
    invalid("Object.assign(Probe.prototype, { componentWillUnmount() {} });"),
    invalid("Probe.prototype[key] = fn;"),
    invalid("Object.assign(Probe.prototype, { [key]: fn });"),
    invalid("Reflect.defineProperty(Probe.prototype, 'componentDidMount', {});", 2),
    invalid("Reflect.set(Probe.prototype, 'componentDidMount', fn);", 2),
    invalid("class P extends Component { constructor() { super(); Reflect.defineProperty(this, \"componentDidMount\", { value: fn }); } }", 2),
    invalid("const Base = Component; const DID_MOUNT = [\"component\", \"DidMount\"].join(\"\"); class Foo extends Base { [DID_MOUNT]() {} }"),
    invalid("Reflect.setPrototypeOf(Probe.prototype, base);"),
    invalid("const p = Probe.prototype; Object.setPrototypeOf(p, base);"),
    invalid("const O = Object; O.assign(Probe.prototype, { componentDidMount() {} });"),
    invalid("Object.setPrototypeOf(Probe.prototype, { componentDidMount() {} });", 2),
    invalid("const base = { componentDidMount() {} }; Object.assign(Probe.prototype, base);"),
    invalid("const p = Probe.prototype; p['component' + 'DidMount'] = fn;"),
    invalid("import * as dnd from '@dnd-kit/react/hooks'; Object.entries(dnd);"),
    invalid("import * as hooks from 'other'; hooks.useIsomorphicLayoutEffect();"),
    invalid("import * as hooks from 'other'; hooks['useOnValueChange']();"),
    invalid("const R = await import(`react`); R[k](() => {});"),
    invalid("await import(moduleName);"),
    invalid("await import(`other-${moduleName}`);"),
    invalid("let moduleName = 'other'; await import(moduleName);"),
    invalid("await import(getModuleName());"),
    invalid("const moduleName = 'react'; await import(moduleName);"),
    invalid("const moduleName = 'react/jsx-runtime'; await import(moduleName);"),
    invalid("class Example extends React.Component { componentDidMount = () => {}; }"),
    invalid("class Example extends React.Component { [key]() {} }"),
    invalid("class Example extends React.Component { getSnapshotBeforeUpdate() {} }"),
    invalid("class Example extends React.Component { shouldComponentUpdate() {} }"),
    invalid("class Example extends React.PureComponent { UNSAFE_componentWillMount() {} }"),
    invalid("class Example extends Component { componentWillReceiveProps() {} }"),
    invalid("class Example extends React.Component { update() { this.componentDidMount = fn; } }"),
    invalid("class Example extends React.Component { update() { this[key] = fn; } }"),
    invalid("class Example extends React.Component { update() { Object.assign(this, { [key]: fn }); } }"),
    invalid("class Example extends React.Component { update() { Object.defineProperty(this, key, {}); } }"),
    invalid("class Example extends React.Component { update() { Object.defineProperties(this, {}); } }"),
  ],
});

it("enforces the ban across React source and test files", async () => {
  const eslint = new ESLint();
  for (const path of ["packages/components/src/Widget.jsx", "packages/components/src/Widget.tsx", "packages/i18n/src/sample.ts", "apps/desktop/src/__tests__/sample.spec.tsx"]) {
    const [result] = await eslint.lintText('import { useEffect as x } from "react"; x(() => {});', { filePath: path });
    assert.ok(result.messages.some(({ ruleId, severity }) => ruleId === "local/no-react-effects" && severity === 2), path);
  }
  const [scriptResult] = await eslint.lintText("await import(getModuleName());", { filePath: "scripts/security/sample.test.mjs" });
  assert.equal(scriptResult.messages.filter(({ ruleId }) => ruleId === "local/no-react-effects").length, 0);
});
