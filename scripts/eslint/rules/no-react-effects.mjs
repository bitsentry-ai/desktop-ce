const hooks = new Set(["Effect", "LayoutEffect", "InsertionEffect", "EffectEvent"].map((suffix) => `use${suffix}`));
const hookDeclaration = /^use\w*Effect(Event)?$/;
const classLifecycles = new Set(["componentDidMount", "componentDidUpdate", "componentWillUnmount"]);
const transparentExpressions = new Set([
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "TSParenthesizedExpression",
  "TSTypeAssertion",
  "TSInstantiationExpression",
]);

function staticName(node) {
  if (node.type === "Identifier") return node.name;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (node.type === "TemplateLiteral" && node.expressions.length === 0) return node.quasis[0]?.value.cooked;
  return undefined;
}

function memberName(node) {
  if (!node.computed) return staticName(node.property);
  if (node.property.type === "Identifier") return undefined;
  return staticName(node.property);
}

function bindingOf(sourceCode, node) {
  for (let scope = sourceCode.getScope(node); scope !== null; scope = scope.upper) {
    const variable = scope.set.get(node.name);
    if (variable) return variable;
  }
}

function isReactNamespaceBinding(sourceCode, node) {
  if (node.type !== "Identifier") return false;
  const binding = bindingOf(sourceCode, node);
  return binding?.defs.some((definition) => {
    if (definition.type !== "ImportBinding") return false;
    if (definition.node.type === "TSImportEqualsDeclaration") {
      return definition.node.moduleReference.expression?.value === "react";
    }
    if (definition.parent.source.value !== "react") return false;
    return definition.node.type === "ImportDefaultSpecifier" || definition.node.type === "ImportNamespaceSpecifier" ||
      (definition.node.type === "ImportSpecifier" && staticName(definition.node.imported) === "default");
  }) === true;
}

function isReactNamespaceExpression(sourceCode, node) {
  let current = node;
  while (transparentExpressions.has(current.type)) current = current.expression;
  if (isReactNamespaceBinding(sourceCode, current)) return true;
  if (current.type !== "MemberExpression" || memberName(current) !== "default") return false;
  return isReactNamespaceExpression(sourceCode, current.object);
}

function isMemberObject(node) {
  let current = node;
  let parent = current.parent;
  while (parent !== undefined && transparentExpressions.has(parent.type)) {
    current = parent;
    parent = current.parent;
  }
  return parent?.type === "MemberExpression" && parent.object === current;
}

function isStaticMemberUse(node) {
  let current = node;
  let parent = current.parent;
  while (parent !== undefined && transparentExpressions.has(parent.type)) {
    current = parent;
    parent = current.parent;
  }
  return parent?.type === "MemberExpression" && parent.object === current && memberName(parent) !== undefined;
}

function isTypeUse(node) {
  let current = node;
  let parent = current.parent;
  while (parent?.type === "TSQualifiedName" && parent.left === current) {
    current = parent;
    parent = current.parent;
  }
  return parent?.type === "TSTypeReference" || parent?.type === "TSTypeQuery";
}

function patternIdentifiers(node, visit) {
  if (node.type === "Identifier") {
    visit(node);
    return;
  }
  if (node.type === "AssignmentPattern") {
    patternIdentifiers(node.left, visit);
    return;
  }
  if (node.type === "RestElement") {
    patternIdentifiers(node.argument, visit);
    return;
  }
  if (node.type === "ArrayPattern") {
    node.elements.forEach((element) => { if (element !== null) patternIdentifiers(element, visit); });
    return;
  }
  if (node.type === "ObjectPattern") {
    node.properties.forEach((property) => {
      if (property.type === "Property") patternIdentifiers(property.value, visit);
      else patternIdentifiers(property.argument, visit);
    });
    return;
  }
  if (node.type === "TSParameterProperty") patternIdentifiers(node.parameter, visit);
}

export const noReactEffectsRule = {
  meta: {
    type: "problem",
    schema: [],
    messages: {
      banned: "These hooks are banned. Derive during render, act in the event handler, or reset with a key. Use TanStack Query for data, useSyncExternalStore with a subscribe that only adds and removes listeners, a ref callback with cleanup for DOM work, or an installer called once from the app entry.",
    },
  },
  create(context) {
    const sourceCode = context.sourceCode;
    const reported = new Set();
    const report = (node) => {
      const range = `${String(node.range[0])}:${String(node.range[1])}`;
      if (reported.has(range)) return;
      reported.add(range);
      context.report({ node, messageId: "banned" });
    };
    const checkName = (node, wrapper = false) => {
      const name = staticName(node);
      if (hooks.has(name) || (wrapper && hookDeclaration.test(name ?? ""))) report(node);
    };
    const checkFunction = (node) => {
      if (node.id !== null && node.id !== undefined) checkName(node.id, true);
      node.params.forEach((parameter) => { patternIdentifiers(parameter, checkName); });
    };
    const checkClassMember = (node) => {
      checkName(node.key, true);
      if (classLifecycles.has(staticName(node.key))) report(node.key);
    };
    return {
      CallExpression(node) {
        if (node.callee.type === "Identifier" && hooks.has(node.callee.name) && !bindingOf(sourceCode, node.callee)?.defs.length) report(node.callee);
      },
      ImportDefaultSpecifier(node) { checkName(node.local); },
      ImportNamespaceSpecifier(node) { checkName(node.local); },
      ImportSpecifier(node) {
        if (hooks.has(staticName(node.imported)) || hooks.has(staticName(node.local))) report(node);
      },
      ExportAllDeclaration(node) {
        if (node.source.value === "react") report(node);
      },
      ExportSpecifier(node) {
        if (hooks.has(staticName(node.local)) || hooks.has(staticName(node.exported))) report(node);
        if (node.parent.source?.value === "react" && (staticName(node.local) === "default" || staticName(node.exported) === "default")) report(node);
      },
      ImportExpression(node) {
        if (node.source.type === "Literal" && node.source.value === "react") report(node);
      },
      FunctionDeclaration: checkFunction,
      FunctionExpression: checkFunction,
      ArrowFunctionExpression: checkFunction,
      TSDeclareFunction: checkFunction,
      VariableDeclarator(node) {
        patternIdentifiers(node.id, (identifier) => { checkName(identifier, node.id.type === "Identifier"); });
      },
      Property(node) {
        if (node.parent.type === "ObjectPattern" && hooks.has(staticName(node.key))) report(node.key);
        if (node.parent.type === "ObjectExpression" && (node.method || node.value.type === "FunctionExpression" || node.value.type === "ArrowFunctionExpression")) checkName(node.key, true);
      },
      MethodDefinition: checkClassMember,
      PropertyDefinition: checkClassMember,
      TSAbstractMethodDefinition: checkClassMember,
      TSAbstractPropertyDefinition: checkClassMember,
      Literal(node) {
        if (hooks.has(node.value) && node.parent.type !== "TSLiteralType") report(node);
      },
      TemplateLiteral(node) {
        if (node.expressions.length === 0 && hooks.has(node.quasis[0]?.value.cooked) && node.parent.type !== "TSLiteralType") report(node);
      },
      MemberExpression(node) {
        const name = memberName(node);
        if (hooks.has(name)) report(node.property);
        const reactObject = isReactNamespaceExpression(sourceCode, node.object);
        if (name === undefined && reactObject) report(node);
        if (reactObject && name?.startsWith("__") === true) report(node.property);
        if (name === "default" && isReactNamespaceBinding(sourceCode, node.object) && !isMemberObject(node) && !isTypeUse(node)) report(node);
      },
      Identifier(node) {
        if (!isReactNamespaceBinding(sourceCode, node)) return;
        if (node.parent.type.startsWith("Import") || node.parent.type === "TSImportEqualsDeclaration") return;
        if (isStaticMemberUse(node) || isTypeUse(node)) return;
        if (node.parent.type === "MemberExpression" && node.parent.object === node) return;
        report(node);
      },
    };
  },
};
