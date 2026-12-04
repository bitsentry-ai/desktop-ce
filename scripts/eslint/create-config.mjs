// Mirrored factory: edit this file with its counterpart in the sibling repository.
import js from "@eslint/js";
import vitest from "@vitest/eslint-plugin";
import globals from "globals";
import reactHooks from "eslint-plugin-react-hooks";
import reactRefresh from "eslint-plugin-react-refresh";
import sonarjs from "eslint-plugin-sonarjs";
import unicorn from "eslint-plugin-unicorn";
import tseslint from "typescript-eslint";
import { qualityPlugin } from "./quality-plugin.mjs";
import { filenameMatchesExportRule } from "./rules/filename-matches-export.mjs";
import { noExportedFunctionExpressionsRule } from "./rules/no-exported-function-expressions.mjs";
import { noExportedStringUnionsRule } from "./rules/no-exported-string-unions.mjs";
import { noModuleMockingRule } from "./rules/no-module-mocking.mjs";
import { noMultilineTernaryRule } from "./rules/no-multiline-ternary.mjs";
import { noReactEffectsRule } from "./rules/no-react-effects.mjs";
import { staticLogMessageRule } from "./rules/static-log-message.mjs";

const sharedIgnores = [
  "**/node_modules/**",
  "**/.turbo/**",
  "**/.cache/**",
  "**/coverage/**",
  "**/dist/**",
  ".worktrees/**",
  "**/build/**",
  "**/out/**",
  "**/release/**",
  "**/playwright-report/**",
  "**/.generated-trpc-types/**",
  "**/src/@generated/**",
  "apps/desktop/src/main/generated/**",
  "**/generated/**",
  "**/*.d.ts",
];

const sharedStyleRules = {
  eqeqeq: ["error", "always", { null: "ignore" }],
  "no-var": "error",
};

const localPlugin = {
  rules: {
    "filename-matches-export": filenameMatchesExportRule,
    "no-exported-function-expressions": noExportedFunctionExpressionsRule,
    "no-exported-string-unions": noExportedStringUnionsRule,
    "no-module-mocking": noModuleMockingRule,
    "no-multiline-ternary": noMultilineTernaryRule,
    "no-react-effects": noReactEffectsRule,
    "static-log-message": staticLogMessageRule,
  },
};

const qualityRules = Object.fromEntries(
  Object.keys(qualityPlugin.rules).map((name) => [`quality/${name}`, "error"]),
);

// Correctness: catch dead code, lost error causes, and impossible control flow.
const correctnessRules = {
  "array-callback-return": "error",
  "default-case-last": "error",
  "no-constructor-return": "error",
  "no-empty": "error",
  "no-self-compare": "error",
  "no-sequences": "error",
  "no-throw-literal": "error",
  "no-unmodified-loop-condition": "error",
  "no-unreachable-loop": "error",
  "no-useless-assignment": "error",
  "no-useless-catch": "error",
  "preserve-caught-error": "error",
  "prefer-promise-reject-errors": "error",
  radix: "error",
  "require-yield": "error",
  "@typescript-eslint/no-loop-func": "error",
  "@typescript-eslint/no-non-null-assertion": "error",
  "@typescript-eslint/no-unused-vars": [
    "error",
    {
      argsIgnorePattern: "^_",
      caughtErrors: "none",
      destructuredArrayIgnorePattern: "^_",
      ignoreRestSiblings: true,
      varsIgnorePattern: "^_",
    },
  ],
  "unicorn/error-message": "error",
  "unicorn/no-instanceof-array": "error",
  "unicorn/prefer-number-properties": "error",
  "unicorn/throw-new-error": "error",
  "local/no-module-mocking": "error",
  "local/static-log-message": "error",
};

// Readability: one obvious way to express a branch, loop, or lookup.
const readabilityRules = {
  "local/no-multiline-ternary": "error",
  "no-case-declarations": "error",
  "no-else-return": "error",
  "no-implicit-coercion": "error",
  "no-lonely-if": "error",
  "no-return-assign": "error",
  "no-unneeded-ternary": "error",
  "no-useless-computed-key": "error",
  "no-useless-concat": "error",
  "no-useless-escape": "error",
  "no-useless-rename": "error",
  "no-useless-return": "error",
  "object-shorthand": "error",
  "prefer-arrow-callback": ["error", { allowNamedFunctions: true }],
  "prefer-const": "error",
  "prefer-exponentiation-operator": "error",
  "prefer-object-spread": "error",
  "@typescript-eslint/consistent-generic-constructors": "error",
  "@typescript-eslint/default-param-last": "error",
  "@typescript-eslint/no-confusing-non-null-assertion": "error",
  "@typescript-eslint/no-empty-object-type": "error",
  "@typescript-eslint/no-inferrable-types": "error",
  "@typescript-eslint/no-useless-empty-export": "error",
  "@typescript-eslint/prefer-for-of": "error",
  "@typescript-eslint/prefer-function-type": "error",
  "sonarjs/cognitive-complexity": ["error", 15],
  "sonarjs/no-nested-conditional": "error",
  "unicorn/no-unnecessary-boolean-comparison": "error",
  "unicorn/no-unreadable-iife": "error",
  "unicorn/no-useless-boolean-cast": "error",
  "unicorn/no-useless-fallback-in-spread": "error",
  "unicorn/no-useless-promise-resolve-reject": "error",
  "unicorn/no-useless-switch-case": "error",
  "unicorn/no-zero-fractions": "error",
  "unicorn/prefer-array-find": "error",
  "unicorn/prefer-array-flat": "error",
  "unicorn/prefer-array-flat-map": "error",
  "unicorn/prefer-array-index-of": "error",
  "unicorn/prefer-array-some": "error",
  "unicorn/prefer-date-now": "error",
  "unicorn/prefer-default-parameters": "error",
  "unicorn/prefer-else-if": "error",
  "unicorn/prefer-includes": "error",
  "unicorn/prefer-logical-operator-over-ternary": "error",
  "unicorn/prefer-optional-catch-binding": "error",
  "unicorn/prefer-regexp-test": "error",
  "unicorn/prefer-single-call": "error",
  "unicorn/prefer-string-slice": "error",
  "unicorn/prefer-string-starts-ends-with": "error",
  "local/filename-matches-export": "error",
  "local/no-exported-function-expressions": "error",
  "local/no-exported-string-unions": "error",
};

const sharedTypeScriptRules = {
  ...sharedStyleRules,
  ...correctnessRules,
  ...readabilityRules,
  ...qualityRules,
  "no-unused-vars": "off",
  "@typescript-eslint/no-explicit-any": [
    "error",
    {
      fixToUnknown: true,
      ignoreRestArgs: false,
    },
  ],
};

const sharedGlobals = {
  ...globals.browser,
  ...globals.node,
  ...globals.jest,
};

const testStyleRuleOverrides = {
  files: [
    "**/*.{spec,test}.{ts,tsx}",
    "**/*.e2e-spec.ts",
    "**/__tests__/**/*.{ts,tsx}",
  ],
  rules: {
    "@typescript-eslint/consistent-type-assertions": "off",
    "@typescript-eslint/no-extraneous-class": "off",
    "@typescript-eslint/no-non-null-assertion": "off",
    "local/filename-matches-export": "off",
    "sonarjs/no-clear-text-protocols": "off",
    "sonarjs/no-hardcoded-ip": "off",
    "sonarjs/no-hardcoded-passwords": "off",
  },
};

const vitestTestRules = {
  files: [...testStyleRuleOverrides.files, "**/*.contract.ts"],
  plugins: { vitest },
  rules: {
    "vitest/expect-expect": [
      "error",
      {
        assertFunctionNames: [
          "expect",
          "expectTypeOf",
          "assert",
          "assertEqual",
          "assertDeepEqual",
        ],
      },
    ],
    "vitest/no-conditional-expect": "error",
    "vitest/no-disabled-tests": "error",
    "vitest/no-focused-tests": "error",
    "vitest/valid-describe-callback": "error",
    "vitest/valid-expect": ["error", { maxArgs: 2 }],
    "vitest/warn-todo": "error",
  },
};

// Build and smoke scripts load compiled CommonJS output at runtime.
const scriptRequireOverride = {
  files: ["**/scripts/**/*.{ts,mts,cts}"],
  rules: {
    "@typescript-eslint/no-require-imports": "off",
  },
};

// WorkOS publishes this fixed webhook CIDR as part of its documented allowlist.
const workosWebhookIpOverride = {
  files: ["**/workos-webhook.controller.ts"],
  rules: {
    "sonarjs/no-hardcoded-ip": "off",
  },
};

// Seed records use private-network examples as intentional fixture data.
const demoFixtureIpOverride = {
  files: ["**/seed-comprehensive.ts"],
  rules: {
    "sonarjs/no-hardcoded-ip": "off",
  },
};

export function createPackageConfig({
  ignores = [],
  react = false,
  extraRules = {},
  tsconfigRootDir,
  overrides = [],
} = {}) {
  const reactRules = react
    ? {
        "react-hooks/rules-of-hooks": "error",
        "react-hooks/exhaustive-deps": "error",
        "react-hooks/set-state-in-effect": "error",
        "react-hooks/refs": "error",
        "react-hooks/purity": "error",
        "react-hooks/immutability": "error",
        "react-hooks/static-components": "error",
        "react-hooks/set-state-in-render": "error",
        "react-hooks/preserve-manual-memoization": "error",
        "react-refresh/only-export-components": [
          "error",
          { allowConstantExport: true },
        ],
      }
    : {};

  return tseslint.config(
    { ignores: [...sharedIgnores, ...ignores] },
    { linterOptions: { reportUnusedDisableDirectives: "error" } },
    {
      extends: [
        js.configs.recommended,
        ...tseslint.configs.strict,
        { ...sonarjs.configs.recommended, plugins: {} },
      ],
      files: ["**/*.{ts,tsx,mts,cts}"],
      languageOptions: {
        ecmaVersion: 2022,
        sourceType: "module",
        globals: sharedGlobals,
        parserOptions: { tsconfigRootDir },
      },
      plugins: {
        local: localPlugin,
        quality: qualityPlugin,
        sonarjs,
        unicorn,
        ...(react
          ? {
              "react-hooks": reactHooks,
              "react-refresh": reactRefresh,
            }
          : {}),
      },
      rules: {
        ...sharedTypeScriptRules,
        ...reactRules,
        ...extraRules,
      },
    },
    {
      files: ["**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}"],
      ignores: ["scripts/**"],
      languageOptions: { parserOptions: { ecmaFeatures: { jsx: true } } },
      plugins: { local: localPlugin },
      rules: { "local/no-react-effects": "error" },
    },
    testStyleRuleOverrides,
    vitestTestRules,
    scriptRequireOverride,
    workosWebhookIpOverride,
    demoFixtureIpOverride,
    ...overrides,
  );
}
