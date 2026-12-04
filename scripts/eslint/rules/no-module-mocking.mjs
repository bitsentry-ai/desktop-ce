/* License: Adapted from dmmulroy/anti-slop no-module-mocking (MIT, Copyright (c) 2026 Dillon Mulroy). */

const typeDefinitionKinds = new Set(["Type"]);
const moduleMockMethods = new Set(["doMock", "mock", "setMock", "unstable_mockModule"]);

function isRecord(value) {
  return typeof value === "object" && value !== null;
}

function isCallExpression(node) {
  return isRecord(node) && node.type === "CallExpression";
}

function resolveVariable(sourceCode, identifier) {
  let scope = sourceCode.getScope(identifier);
  while (scope !== null) {
    const variable = scope.set.get(identifier.name);
    if (variable !== undefined) return variable;
    scope = scope.upper;
  }
  return undefined;
}

function importedName(node) {
  if (node.type !== "ImportSpecifier") return undefined;
  if (node.imported.type === "Identifier") return node.imported.name;
  if (typeof node.imported.value === "string") return node.imported.value;
  return undefined;
}

function isTypeOnly(definition) {
  if (typeDefinitionKinds.has(definition.type)) return true;
  if (definition.type !== "ImportBinding") return false;
  return isRecord(definition.parent) && (definition.parent.importKind === "type" || isRecord(definition.node) && definition.node.importKind === "type");
}

function isTestFrameworkImport(definition) {
  if (definition.type !== "ImportBinding" || definition.parent.type !== "ImportDeclaration") return false;
  const source = definition.parent.source.value;
  const name = importedName(definition.node);
  return (source === "vitest" && name === "vi") || (source === "@jest/globals" && name === "jest");
}

function isTestFrameworkObject(sourceCode, expression) {
  if (expression.type !== "Identifier") return false;
  const variable = resolveVariable(sourceCode, expression);
  const valueDefinitions = variable?.defs.filter((definition) => !isTypeOnly(definition)) ?? [];
  if (valueDefinitions.length === 0) {
    return expression.name === "vi" || expression.name === "jest";
  }
  return valueDefinitions.some(isTestFrameworkImport);
}

function moduleMockCall(sourceCode, callee) {
  if (callee.type !== "MemberExpression" || !isTestFrameworkObject(sourceCode, callee.object)) return false;
  let method;
  if (callee.computed) {
    if (callee.property.type === "Literal" && typeof callee.property.value === "string") {
      method = callee.property.value;
    }
  } else if (callee.property.type === "Identifier") {
    method = callee.property.name;
  }
  return method !== undefined && moduleMockMethods.has(method);
}

/** Disallows Vitest and Jest module mocking in favor of injected dependencies and small fakes. */
export const noModuleMockingRule = {
  meta: {
    type: "problem",
    docs: { description: "Disallow Vitest and Jest module mocking" },
    schema: [],
    messages: {
      moduleMock:
        "Module mocking (`vi.mock`, `jest.mock`, `doMock`, `unstable_mockModule`) swaps out a whole module, so the test checks wiring instead of behavior. Pass the dependency in (a constructor or function parameter, or a NestJS provider override with `useValue`) and give the test a small fake, or test through the real entry point. `vi.fn`, `vi.spyOn`, `jest.fn` and `jest.spyOn` are still fine.",
    },
  },
  create(context) {
    function check(node) {
      if (!isCallExpression(node) || !moduleMockCall(context.sourceCode, node.callee)) return;
      context.report({ node, messageId: "moduleMock" });
    }
    return { CallExpression: check };
  },
};
