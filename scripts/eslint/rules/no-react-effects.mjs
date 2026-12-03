const hooks = new Set(["Effect", "LayoutEffect", "InsertionEffect", "EffectEvent", "ImperativeHandle"].map((suffix) => `use${suffix}`));
const hookDeclaration = /^use\w*Effect(Event)?$/;
const importedHookDeclaration = /^use\w*Effect(Event)?$/;
const classLifecycles = new Set(["componentDidMount", "componentDidUpdate", "componentWillUnmount", "getSnapshotBeforeUpdate", "shouldComponentUpdate"]);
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

function staticImportSource(sourceCode, node, seen = new Set()) {
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (node.type === "TemplateLiteral" && node.expressions.length === 0) return node.quasis[0]?.value.cooked;
  if (node.type !== "Identifier" || seen.has(node.name)) return undefined;
  seen.add(node.name);
  const definition = bindingOf(sourceCode, node)?.defs[0];
  if (definition?.type !== "Variable" || definition.parent.kind !== "const" || definition.node.init === null || definition.node.init === undefined) return undefined;
  return staticImportSource(sourceCode, definition.node.init, seen);
}

function isNamespaceBinding(sourceCode, node) {
  if (node.type !== "Identifier") return false;
  return bindingOf(sourceCode, node)?.defs.some((definition) => definition.type === "ImportBinding" && definition.node.type === "ImportNamespaceSpecifier") === true;
}

function isPrototypeTarget(node) {
  return node.type === "MemberExpression" && memberName(node) === "prototype";
}

function isPrototypeExpression(sourceCode, node, seen = new Set()) {
  if (isPrototypeTarget(node)) return true;
  if (node.type !== "Identifier" || seen.has(node.name)) return false;
  seen.add(node.name);
  const definition = bindingOf(sourceCode, node)?.defs[0];
  if (definition?.type !== "Variable" || definition.node.init === null || definition.node.init === undefined) return false;
  return isPrototypeExpression(sourceCode, definition.node.init, seen);
}

function isObjectExpression(sourceCode, node, seen = new Set()) {
  if (node.type !== "Identifier") return false;
  const binding = bindingOf(sourceCode, node);
  if (node.name === "Object" && (binding === undefined || binding.defs.length === 0)) return true;
  if (seen.has(node.name)) return false;
  seen.add(node.name);
  const definition = bindingOf(sourceCode, node)?.defs[0];
  if (definition?.type !== "Variable" || definition.node.init === null || definition.node.init === undefined) return false;
  return isObjectExpression(sourceCode, definition.node.init, seen);
}

function hasDynamicMemberKey(node) {
  return node.computed && !(node.property.type === "Literal" || (node.property.type === "TemplateLiteral" && node.property.expressions.length === 0));
}

function hasDynamicClassKey(node) {
  return node.computed && !(node.key.type === "Literal" || (node.key.type === "TemplateLiteral" && node.key.expressions.length === 0));
}

function isReactComponentClass(node) {
  if (node.superClass === null || node.superClass === undefined) return false;
  if (node.superClass.type === "Identifier") return node.superClass.name === "Component" || node.superClass.name === "PureComponent";
  return node.superClass.type === "MemberExpression" && (memberName(node.superClass) === "Component" || memberName(node.superClass) === "PureComponent");
}

function containingComponentClass(node) {
  for (let current = node.parent; current !== undefined && current !== null; current = current.parent) {
    if (current.type === "ClassDeclaration" || current.type === "ClassExpression") return isReactComponentClass(current) ? current : null;
  }
  return null;
}

function containingDerivedClass(node) {
  for (let current = node.parent; current !== undefined && current !== null; current = current.parent) {
    if (current.type === "ClassDeclaration" || current.type === "ClassExpression") return current.superClass === null || current.superClass === undefined ? null : current;
  }
  return null;
}

function isBannedClassLifecycle(name) {
  if (typeof name !== "string") return false;
  return classLifecycles.has(name) || name.startsWith("componentWill") || name.startsWith("UNSAFE_");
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
      const component = containingComponentClass(node);
      if (containingDerivedClass(node) !== null && hasDynamicClassKey(node)) report(node.key);
      const name = staticName(node.key);
      if (classLifecycles.has(name) || (component !== null && isBannedClassLifecycle(name))) report(node.key);
    };
    const checkObjectMutation = (node, method) => {
      const target = node.arguments[0];
      const componentTarget = target?.type === "ThisExpression" && containingComponentClass(node) !== null;
      if (componentTarget) report(node.callee.property);
      const prototypeTarget = target !== undefined && isPrototypeExpression(sourceCode, target);
      if (method === "defineProperty") {
        const key = node.arguments[1];
        if (key === undefined) return;
        if (isBannedClassLifecycle(staticName(key)) || (prototypeTarget && (key.type === "Identifier" || staticName(key) === undefined))) report(key);
        return;
      }
      for (const source of node.arguments.slice(1)) {
        if (source.type !== "ObjectExpression") continue;
        for (const property of source.properties) {
          if (property.type !== "Property") continue;
          if (isBannedClassLifecycle(staticName(property.key)) || (prototypeTarget && property.computed)) report(property.key);
        }
      }
    };
    return {
      CallExpression(node) {
        if (node.callee.type === "Identifier" && hooks.has(node.callee.name) && !bindingOf(sourceCode, node.callee)?.defs.length) report(node.callee);
        if (node.callee.type !== "MemberExpression") return;
        const target = node.arguments[0];
        if (node.callee.object.type === "Identifier" && node.callee.object.name === "Reflect" && target !== undefined) {
          const componentTarget = target.type === "ThisExpression" && containingComponentClass(node) !== null;
          if (componentTarget || isPrototypeExpression(sourceCode, target)) report(target);
        }
        if (!isObjectExpression(sourceCode, node.callee.object)) return;
        const method = memberName(node.callee);
        if (method === "setPrototypeOf" && target !== undefined && isPrototypeExpression(sourceCode, target)) report(target);
        if (method === "assign" || method === "defineProperty" || method === "defineProperties") checkObjectMutation(node, method);
      },
      AssignmentExpression(node) {
        if (node.left.type !== "MemberExpression") return;
        const componentTarget = node.left.object.type === "ThisExpression" && containingComponentClass(node) !== null;
        if (isBannedClassLifecycle(memberName(node.left)) || (hasDynamicMemberKey(node.left) && (componentTarget || isPrototypeExpression(sourceCode, node.left.object)))) report(node.left.property);
      },
      ImportDeclaration(node) {
        if (node.source.value === "@dnd-kit/react/hooks") report(node.source);
      },
      ImportDefaultSpecifier(node) { checkName(node.local); },
      ImportNamespaceSpecifier(node) { checkName(node.local); },
      ImportSpecifier(node) {
        if (node.parent.source.value === "@dnd-kit/react/hooks") return;
        const imported = staticName(node.imported);
        const local = staticName(node.local);
        if (hooks.has(imported) || hooks.has(local) || importedHookDeclaration.test(imported ?? "") || importedHookDeclaration.test(local ?? "") || imported === "useOnValueChange" || local === "useOnValueChange") report(node);
      },
      ExportAllDeclaration(node) {
        if (node.source.value === "react") report(node);
      },
      ExportSpecifier(node) {
        if (hooks.has(staticName(node.local)) || hooks.has(staticName(node.exported))) report(node);
        if (node.parent.source?.value === "react" && (staticName(node.local) === "default" || staticName(node.exported) === "default")) report(node);
      },
      ImportExpression(node) {
        const source = staticImportSource(sourceCode, node.source);
        if (source === undefined || source === "react" || source.startsWith("react/") || source === "@dnd-kit/react/hooks") report(node.source);
      },
      FunctionDeclaration: checkFunction,
      FunctionExpression: checkFunction,
      ArrowFunctionExpression: checkFunction,
      TSDeclareFunction: checkFunction,
      VariableDeclarator(node) {
        patternIdentifiers(node.id, (identifier) => { checkName(identifier, node.id.type === "Identifier"); });
      },
      Property(node) {
        const name = staticName(node.key);
        if (node.parent.type === "ObjectExpression" && isBannedClassLifecycle(name)) report(node.key);
        if (node.parent.type === "ObjectPattern" && (hooks.has(name) || importedHookDeclaration.test(name ?? "") || name === "useOnValueChange")) report(node.key);
        if (node.parent.type === "ObjectExpression" && (node.method || node.value.type === "FunctionExpression" || node.value.type === "ArrowFunctionExpression")) checkName(node.key, true);
      },
      MethodDefinition: checkClassMember,
      PropertyDefinition: checkClassMember,
      TSAbstractMethodDefinition: checkClassMember,
      TSAbstractPropertyDefinition: checkClassMember,
      Literal(node) {
        if ((hooks.has(node.value) || isBannedClassLifecycle(node.value)) && node.parent.type !== "TSLiteralType") report(node);
      },
      TemplateLiteral(node) {
        if (node.expressions.length === 0 && (hooks.has(node.quasis[0]?.value.cooked) || isBannedClassLifecycle(node.quasis[0]?.value.cooked)) && node.parent.type !== "TSLiteralType") report(node);
      },
      MemberExpression(node) {
        const name = memberName(node);
        if (hooks.has(name) || isBannedClassLifecycle(name)) report(node.property);
        if ((importedHookDeclaration.test(name ?? "") || name === "useOnValueChange") && isNamespaceBinding(sourceCode, node.object)) report(node.property);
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
