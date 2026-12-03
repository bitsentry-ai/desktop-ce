const hooks = new Set(["useEffect", "useLayoutEffect", "useInsertionEffect", "useEffectEvent"]);

function nameOf(node) {
  return node.type === "Identifier" ? node.name : node.value;
}

function bindingOf(sourceCode, node) {
  for (let scope = sourceCode.getScope(node); scope !== null; scope = scope.upper) {
    const variable = scope.set.get(node.name);
    if (variable) return variable;
  }
}

function reactObject(sourceCode, node, seen = new Set()) {
  if (node.type === "AwaitExpression") return node.argument.type === "ImportExpression" && node.argument.source.value === "react";
  if (node.type === "CallExpression") return node.callee.name === "require" && node.arguments[0]?.value === "react";
  if (node.type !== "Identifier") return false;
  const binding = bindingOf(sourceCode, node);
  if (!binding?.defs.length) return node.name === "React";
  if (seen.has(binding)) return false;
  seen.add(binding);
  return binding.defs.some((definition) => {
    if (definition.type === "Variable") {
      const { id, init } = definition.node;
      return id.type === "Identifier" && init != null && reactObject(sourceCode, init, seen);
    }
    if (definition.type !== "ImportBinding") return false;
    if (definition.node.type === "TSImportEqualsDeclaration") return definition.node.moduleReference.expression?.value === "react";
    return definition.parent.source.value === "react" &&
      (definition.node.type !== "ImportSpecifier" || nameOf(definition.node.imported) === "default");
  });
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
    const check = (node) => {
      if (hooks.has(nameOf(node))) context.report({ node, messageId: "banned" });
    };
    return {
      CallExpression({ callee }) {
        if (callee.type === "Identifier" && hooks.has(callee.name) && !bindingOf(context.sourceCode, callee)?.defs.length) check(callee);
      },
      ImportSpecifier(node) {
        if (node.parent.source.value === "react") check(node.imported);
      },
      ExportSpecifier(node) {
        if (node.parent.source?.value === "react") check(node.local);
      },
      MemberExpression(node) {
        if (node.computed && node.property.type !== "Literal") return;
        if (hooks.has(nameOf(node.property)) && reactObject(context.sourceCode, node.object)) check(node.property);
      },
      VariableDeclarator(node) {
        if (node.id.type !== "ObjectPattern" || !node.init || !reactObject(context.sourceCode, node.init)) return;
        for (const property of node.id.properties) {
          if (property.type === "Property" && (!property.computed || property.key.type === "Literal")) check(property.key);
        }
      },
    };
  },
};
