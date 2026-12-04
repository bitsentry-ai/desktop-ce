import { posix } from "node:path";
import { getStaticValue } from "@eslint-community/eslint-utils";

const hooks = new Set(["Effect", "LayoutEffect", "InsertionEffect", "EffectEvent", "ImperativeHandle"].map((suffix) => `use${suffix}`));
const hookDeclaration = /^use\w*Effect(Event)?$/;
const importedHookDeclaration = /^use\w*Effect(Event)?$/;
const classLifecycles = new Set(["componentDidMount", "componentDidUpdate", "componentWillUnmount", "componentDidCatch", "getSnapshotBeforeUpdate", "shouldComponentUpdate"]);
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

function unwrap(node) {
  while (transparentExpressions.has(node.type) || node.type === "ChainExpression") node = node.expression;
  return node;
}

function loaderMemberName(sourceCode, node) {
  return node.computed ? staticStringValue(sourceCode, node.property) : memberName(node);
}

function globalName(sourceCode, node) {
  if (node.type === "Identifier" && !bindingOf(sourceCode, node)?.defs.length) return node.name;
}

function methodFromPattern(sourceCode, pattern, name) {
  if (pattern.type !== "ObjectPattern") return;
  for (const property of pattern.properties) {
    if (property.type !== "Property") continue;
    const value = property.value.type === "AssignmentPattern" ? property.value.left : property.value;
    if (value.type === "Identifier" && value.name === name)
      return property.computed ? staticStringValue(sourceCode, property.key) : staticName(property.key);
  }
}

function resolveAlias(sourceCode, expression, seen = new Set()) {
  const node = unwrap(expression);
  if (node.type !== "Identifier") return node;
  const definition = bindingOf(sourceCode, node)?.defs[0];
  if (definition?.type !== "Variable" || definition.node.init == null || seen.has(definition.node)) return node;
  seen.add(definition.node);
  const { id, init } = definition.node;
  if (id.type === "Identifier") return resolveAlias(sourceCode, init, seen);
  if (id.type !== "ArrayPattern") return node;
  const array = resolveAlias(sourceCode, init, seen);
  if (array.type !== "ArrayExpression") return node;
  const index = id.elements.findIndex((element) => element?.type === "Identifier" && element.name === node.name);
  if (index < 0 || array.elements.slice(0, index + 1).some((element) => element?.type === "SpreadElement")) return node;
  const element = array.elements[index];
  return element == null ? node : resolveAlias(sourceCode, element, seen);
}

function isNodeModuleSource(name) {
  return name === "node:module" || name === "module";
}

function isNodeModuleNamespace(sourceCode, expression, seen = new Set()) {
  const node = unwrap(expression);
  if (seen.has(node)) return false;
  seen.add(node);
  if (node.type === "AwaitExpression") {
    const argument = unwrap(node.argument);
    return argument.type === "ImportExpression" &&
      isNodeModuleSource(staticStringValue(sourceCode, argument.source));
  }
  if (node.type === "MemberExpression")
    return loaderMemberName(sourceCode, node) === "default" &&
      isNodeModuleNamespace(sourceCode, node.object, seen);
  if (node.type !== "Identifier") return false;
  const definition = bindingOf(sourceCode, node)?.defs[0];
  if (definition?.type === "Variable" && definition.node.init != null) {
    const initializer = resolveAlias(sourceCode, node);
    return initializer !== node &&
      isNodeModuleNamespace(sourceCode, initializer, seen);
  }
  return definition?.type === "ImportBinding" &&
    definition.parent.type === "ImportDeclaration" &&
    definition.parent.importKind !== "type" &&
    isNodeModuleSource(definition.parent.source.value) &&
    (definition.node.type !== "ImportSpecifier" ||
      definition.node.importKind !== "type");
}

function isCreateRequire(sourceCode, node, seen = new Set()) {
  while (transparentExpressions.has(node.type)) node = node.expression;
  if (node.type === "MemberExpression") return memberName(node) === "createRequire";
  if (node.type !== "Identifier") return false;
  if (node.name === "createRequire") return true;
  if (seen.has(node.name)) return false;
  seen.add(node.name);
  return bindingOf(sourceCode, node)?.defs.some((definition) => {
    if (definition.type === "ImportBinding" && definition.node.type === "ImportSpecifier") {
      return (definition.parent.source.value === "node:module" || definition.parent.source.value === "module") && staticName(definition.node.imported) === "createRequire";
    }
    if (definition.type !== "Variable" || definition.node.init === null || definition.node.init === undefined) return false;
    if (definition.node.id.type === "ObjectPattern") {
      return isNodeModuleNamespace(sourceCode, definition.node.init) && methodFromPattern(sourceCode, definition.node.id, node.name) === "createRequire";
    }
    return isCreateRequire(sourceCode, definition.node.init, seen);
  }) === true;
}

function isRequireLoader(
  sourceCode,
  node,
  seen = new Set(),
) {
  const expression = unwrap(node);
  if (seen.has(expression)) return false;
  seen.add(expression);
  if (expression.type === "CallExpression")
    return isCreateRequire(sourceCode, expression.callee);
  if (expression.type === "SequenceExpression")
    return expression.expressions.some((operand) => isRequireLoader(sourceCode, operand, seen));
  if (expression.type === "ConditionalExpression")
    return isRequireLoader(sourceCode, expression.consequent, seen) ||
      isRequireLoader(sourceCode, expression.alternate, seen);
  if (expression.type === "LogicalExpression")
    return isRequireLoader(sourceCode, expression.left, seen) ||
      isRequireLoader(sourceCode, expression.right, seen);
  if (expression.type === "MemberExpression") {
    const name = loaderMemberName(sourceCode, expression);
    if (name === "require") return true;
    if (name !== "_load") return false;
    const owner = unwrap(expression.object);
    return isNodeModuleNamespace(sourceCode, owner) ||
      (owner.type === "MemberExpression" &&
        loaderMemberName(sourceCode, owner) === "constructor" &&
        globalName(sourceCode, unwrap(owner.object)) === "module");
  }
  if (expression.type !== "Identifier") return false;
  const binding = bindingOf(sourceCode, expression);
  if (expression.name === "require" && !binding?.defs.length) return true;
  if (binding === undefined) return false;
  const definition = binding.defs[0];
  if (definition?.type === "Variable") {
    const { id } = definition.node;
    if (methodFromPattern(sourceCode, id, expression.name) === "require") return true;
    if (id.type === "ArrayPattern") {
      const element = resolveAlias(sourceCode, expression);
      return isRequireLoader(sourceCode, element, seen);
    }
  }
  return binding.references.some((reference) => {
    const write = reference.writeExpr;
    const identifier = reference.identifier;
    if (write == null) return false;
    const parent = identifier.parent;
    if (
      parent?.type !== "VariableDeclarator" &&
      parent?.type !== "AssignmentExpression"
    )
      return false;
    return isRequireLoader(sourceCode, write, seen);
  });
}

function loaderCallKind(sourceCode, callee) {
  const expression = unwrap(callee);
  if (isRequireLoader(sourceCode, expression)) return "direct";
  if (expression.type !== "MemberExpression") return;
  const name = loaderMemberName(sourceCode, expression);
  if ((name === "call" || name === "apply") && isRequireLoader(sourceCode, expression.object))
    return name;
}

function requireSource(sourceCode, node, kind) {
  const argument = node.arguments.at(kind === "direct" ? 0 : 1);
  if (argument === undefined) return;
  const expression = resolveAlias(sourceCode, argument);
  if (kind === "apply" && expression.type === "ArrayExpression") {
    const element = expression.elements[0];
    if (element == null || element.type === "SpreadElement") return;
    return staticStringValue(sourceCode, element);
  }
  const value = getStaticValue(unwrap(argument), sourceCode.getScope(unwrap(argument)))?.value;
  if (kind === "apply") {
    if (Array.isArray(value) && typeof value[0] === "string") return value[0];
    return;
  }
  if (typeof value === "string") return value;
}

function isLoadedReactNamespace(sourceCode, node, seen = new Set()) {
  while (transparentExpressions.has(node.type)) node = node.expression;
  if (seen.has(node)) return false;
  seen.add(node);
  if (node.type === "Identifier") {
    const definition = bindingOf(sourceCode, node)?.defs[0];
    if (definition?.type !== "Variable" || definition.node.init === null || definition.node.init === undefined) return false;
    return isLoadedReactNamespace(sourceCode, definition.node.init, seen);
  }
  if (node.type === "CallExpression") {
    const kind = loaderCallKind(sourceCode, node.callee);
    return kind !== undefined && isReactLoaderSource(requireSource(sourceCode, node, kind));
  }
  return node.type === "MemberExpression" && memberName(node) === "default" && isLoadedReactNamespace(sourceCode, node.object, seen);
}

function isNamespaceBinding(sourceCode, node) {
  if (node.type !== "Identifier") return false;
  return bindingOf(sourceCode, node)?.defs.some((definition) => definition.type === "ImportBinding" && definition.node.type === "ImportNamespaceSpecifier") === true;
}

function staticStringValue(sourceCode, node) {
  const evaluated = getStaticValue(node, sourceCode.getScope(node));
  return typeof evaluated?.value === "string" ? evaluated.value : undefined;
}

function isTestDataStringAllowed(sourceCode, node, filename) {
  if (!/(?:^|\/)(?:__tests__\/.*|[^/]+\.(?:spec|test)\.[^/]+)$/.test(filename)) return false;
  if (node.parent.type === "Property" && node.parent.value === node) return true;
  if (node.parent.type === "ArrayExpression") {
    const array = node.parent;
    if (array.parent.type === "CallExpression") {
      const call = resolveBuiltinCall(sourceCode, array.parent);
      if (call?.owner === "Object" || call?.owner === "Reflect") return false;
    }
    if (array.parent.type === "VariableDeclarator" && array.parent.id.type === "Identifier") {
      const binding = sourceCode.getDeclaredVariables(array.parent)[0];
      const spreadToBuiltin = binding?.references.some((reference) => {
        if (reference.identifier.parent.type !== "SpreadElement") return false;
        const callNode = reference.identifier.parent.parent;
        if (callNode.type !== "CallExpression") return false;
        const call = resolveBuiltinCall(sourceCode, callNode);
        return call?.owner === "Object" || call?.owner === "Reflect";
      });
      if (spreadToBuiltin) return false;
    }
    return true;
  }
  if (node.parent.type !== "CallExpression" || !node.parent.arguments.includes(node)) return false;
  if (isObjectExpression(sourceCode, node.parent.callee) || isReflectExpression(sourceCode, node.parent.callee)) return false;
  const call = resolveBuiltinCall(sourceCode, node.parent);
  return call?.owner !== "Object" && call?.owner !== "Reflect";
}

function isPrototypeTarget(node) {
  return node.type === "MemberExpression" && (memberName(node) === "prototype" || memberName(node) === "__proto__");
}

function isPrototypeMember(sourceCode, node) {
  if (isPrototypeTarget(node)) return true;
  if (node.type !== "MemberExpression" || !node.computed) return false;
  const name = staticStringValue(sourceCode, node.property);
  return name === "prototype" || name === "__proto__";
}

function isAllowedPrototypeSpy(sourceCode, node) {
  if (node.parent.type !== "CallExpression" || node.parent.arguments[0] !== node) return false;
  const call = node.parent;
  if (call.callee.type !== "MemberExpression" || memberName(call.callee) !== "spyOn" || call.callee.object.type !== "Identifier" || call.callee.object.name !== "vi") return false;
  const binding = bindingOf(sourceCode, call.callee.object);
  if (binding !== undefined && binding.defs.length > 0) {
    const vitestImport = binding.defs.some((definition) => definition.type === "ImportBinding" && definition.parent.source.value === "vitest");
    if (!vitestImport) return false;
  }
  const key = call.arguments[1];
  return key !== undefined && key.type === "Literal" && typeof key.value === "string" && !isBannedClassLifecycle(key.value);
}

function isAllowedPrototypeSpyCall(sourceCode, node) {
  const target = node.arguments[0];
  return target !== undefined && isPrototypeTarget(target) && isAllowedPrototypeSpy(sourceCode, target);
}

function isBuiltinReferenceAllowed(node) {
  let current = node;
  let parent = current.parent;
  while (parent.type === "SequenceExpression") {
    current = parent;
    parent = current.parent;
  }
  if (parent.type === "CallExpression" && parent.callee === current) return true;
  return parent.type === "MemberExpression" && parent.object === current && (memberName(parent) === "call" || memberName(parent) === "apply");
}

function isPrototypeCallAllowed(sourceCode, node) {
  if (node.parent.type === "BinaryExpression" && (node.parent.operator === "===" || node.parent.operator === "!==")) return true;
  if (node.parent.type !== "VariableDeclarator" || node.parent.id.type !== "Identifier" || node.parent.parent.kind !== "const") return false;
  const binding = sourceCode.getDeclaredVariables(node.parent)[0];
  if (binding === undefined) return false;
  const references = binding.references.filter((reference) => reference.isRead());
  if (references.length === 0) return false;
  return references.every((reference) => {
    const parent = reference.identifier.parent;
    return parent.type === "BinaryExpression" && (parent.operator === "===" || parent.operator === "!==");
  });
}

function isParameterBinding(sourceCode, node) {
  if (node.type !== "Identifier") return false;
  return bindingOf(sourceCode, node)?.defs.some((definition) => definition.type === "Parameter") === true;
}

function isClassBinding(sourceCode, node, seen = new Set()) {
  while (transparentExpressions.has(node.type)) node = node.expression;
  if (node.type === "ConditionalExpression") return isClassBinding(sourceCode, node.consequent, seen) || isClassBinding(sourceCode, node.alternate, seen);
  if (node.type === "LogicalExpression") return isClassBinding(sourceCode, node.left, seen) || isClassBinding(sourceCode, node.right, seen);
  if (node.type === "SequenceExpression") return isClassBinding(sourceCode, node.expressions[node.expressions.length - 1], seen);
  if (node.type !== "Identifier" || seen.has(node.name)) return false;
  seen.add(node.name);
  const binding = bindingOf(sourceCode, node);
  if (binding === undefined) return true;
  if (binding.defs.some((definition) => {
    if (definition.type === "ClassName" || definition.type === "FunctionName" || definition.type === "ImportBinding") return true;
    if (definition.type !== "Variable") return false;
    if (definition.node.id.type === "ArrayPattern" && definition.node.init?.type === "ArrayExpression") {
      return definition.node.init.elements.some((element) => element !== null && isClassBinding(sourceCode, element, seen));
    }
    const init = definition.node.init;
    if (init === null || init === undefined) return false;
    if (init.type === "ClassExpression" || init.type === "FunctionExpression" || init.type === "ArrowFunctionExpression") return true;
    return isClassBinding(sourceCode, init, seen);
  })) return true;
  return binding.references.some((reference) => reference.writeExpr !== null && reference.writeExpr !== undefined && isClassBinding(sourceCode, reference.writeExpr, seen));
}

function isPrototypeReadAllowed(sourceCode, node) {
  if (isAllowedPrototypeSpy(sourceCode, node)) return true;
  const parent = node.parent;
  return parent.type === "MemberExpression" && parent.object === node && memberName(parent) !== undefined && !isBannedClassLifecycle(memberName(parent));
}

function isPrototypeExpression(sourceCode, node, seen = new Set()) {
  if (isPrototypeMember(sourceCode, node)) return true;
  if (node.type === "CallExpression") {
    const call = resolveBuiltinCall(sourceCode, node);
    if (call?.method === "getPrototypeOf") return true;
    if (call?.owner === "Reflect" && call.method === "get") {
      const key = call.args[1];
      if (key === undefined) return false;
      const name = staticStringValue(sourceCode, key);
      return name === "prototype" || name === "__proto__" || name === undefined;
    }
    return false;
  }
  if (node.type !== "Identifier" || seen.has(node.name)) return false;
  seen.add(node.name);
  const definition = bindingOf(sourceCode, node)?.defs[0];
  if (definition?.type !== "Variable" || definition.node.init === null || definition.node.init === undefined) return false;
  return isPrototypeExpression(sourceCode, definition.node.init, seen);
}

function isObjectExpression(sourceCode, node, seen = new Set()) {
  if (node.type === "MemberExpression" && memberName(node) === "Object" && node.object.type === "Identifier" && (node.object.name === "globalThis" || node.object.name === "window")) return true;
  if (node.type !== "Identifier") return false;
  const binding = bindingOf(sourceCode, node);
  if (node.name === "Object" && (binding === undefined || binding.defs.length === 0)) return true;
  if (seen.has(node.name)) return false;
  seen.add(node.name);
  const definition = bindingOf(sourceCode, node)?.defs[0];
  if (definition?.type !== "Variable" || definition.node.init === null || definition.node.init === undefined) return false;
  return isObjectExpression(sourceCode, definition.node.init, seen);
}

function isReflectExpression(sourceCode, node, seen = new Set()) {
  if (node.type === "MemberExpression" && memberName(node) === "Reflect" && node.object.type === "Identifier" && (node.object.name === "globalThis" || node.object.name === "window")) return true;
  if (node.type !== "Identifier") return false;
  const binding = bindingOf(sourceCode, node);
  if (node.name === "Reflect" && (binding === undefined || binding.defs.length === 0)) return true;
  if (seen.has(node.name)) return false;
  seen.add(node.name);
  const definition = binding?.defs[0];
  if (definition?.type !== "Variable" || definition.node.init === null || definition.node.init === undefined) return false;
  return isReflectExpression(sourceCode, definition.node.init, seen);
}

function resolveBuiltinMethod(sourceCode, node, seen = new Set()) {
  if (node.type === "SequenceExpression") return resolveBuiltinMethod(sourceCode, node.expressions[node.expressions.length - 1], seen);
  if (node.type === "MemberExpression") {
    const owner = isObjectExpression(sourceCode, node.object) ? "Object" : isReflectExpression(sourceCode, node.object) ? "Reflect" : undefined;
    const method = node.computed ? staticStringValue(sourceCode, node.property) ?? memberName(node) : memberName(node);
    if (owner === undefined || method === undefined) return undefined;
    return { owner, method, reportNode: node.property };
  }
  if (node.type !== "Identifier" || seen.has(node.name)) return undefined;
  seen.add(node.name);
  const definition = bindingOf(sourceCode, node)?.defs[0];
  if (definition?.type !== "Variable" || definition.node.init === null || definition.node.init === undefined) return undefined;
  if (definition.node.init.type === "MemberExpression") return resolveBuiltinMethod(sourceCode, definition.node.init, seen);
  if (definition.node.id.type !== "ObjectPattern") return undefined;
  const owner = isObjectExpression(sourceCode, definition.node.init) ? "Object" : isReflectExpression(sourceCode, definition.node.init) ? "Reflect" : undefined;
  if (owner === undefined) return undefined;
  for (const property of definition.node.id.properties) {
    if (property.type !== "Property" || property.value.type !== "Identifier" || property.value.name !== node.name) continue;
    const method = property.computed ? staticStringValue(sourceCode, property.key) : staticName(property.key);
    if (method !== undefined) return { owner, method, reportNode: property.value };
  }
  return undefined;
}

function resolveBuiltinCall(sourceCode, node) {
  if (node.callee.type === "MemberExpression" && (memberName(node.callee) === "call" || memberName(node.callee) === "apply")) {
    const method = resolveBuiltinMethod(sourceCode, node.callee.object);
    if (method !== undefined) {
      if (memberName(node.callee) === "call") return { ...method, args: node.arguments.slice(1) };
      const args = node.arguments[1];
      if (args?.type === "ArrayExpression") return { ...method, args: args.elements.filter((argument) => argument !== null) };
    }
  }
  const method = resolveBuiltinMethod(sourceCode, node.callee);
  if (method === undefined) return undefined;
  if (method.owner === "Reflect" && method.method === "apply") {
    const applied = node.arguments[0];
    const args = node.arguments[2];
    if (applied !== undefined && args?.type === "ArrayExpression") {
      const targetMethod = resolveBuiltinMethod(sourceCode, applied);
      if (targetMethod !== undefined) return { ...targetMethod, args: args.elements.filter((argument) => argument !== null) };
    }
  }
  return { ...method, args: node.arguments };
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

function isThisAlias(sourceCode, node, seen = new Set()) {
  if (node.type === "ThisExpression") return true;
  if (node.type !== "Identifier" || seen.has(node.name)) return false;
  seen.add(node.name);
  const definition = bindingOf(sourceCode, node)?.defs[0];
  if (definition?.type !== "Variable" || definition.node.init === null || definition.node.init === undefined) return false;
  return isThisAlias(sourceCode, definition.node.init, seen);
}

function isBannedClassLifecycle(name) {
  if (typeof name !== "string") return false;
  return classLifecycles.has(name) || name.startsWith("componentWill") || name.startsWith("UNSAFE_");
}

function isReactRootModule(source) {
  return source === "react";
}

function isReactDomModule(source) {
  return typeof source === "string" && (source === "react-dom" || source.startsWith("react-dom/"));
}

function isReactRuntimeModule(source) {
  return typeof source === "string" && (source === "react" || source.startsWith("react/") || isReactDomModule(source));
}

function isReactLoaderSource(source) {
  if (source === undefined) return false;
  const path = posix.normalize(source.replaceAll("\\", "/"));
  return (
    isReactRuntimeModule(path) ||
    /(?:^|\/)node_modules\/react(?:-dom)?(?:\/|$)/.test(path)
  );
}

function isReactNamespaceBinding(sourceCode, node, matchesModule = isReactRootModule) {
  if (node.type !== "Identifier") return false;
  const binding = bindingOf(sourceCode, node);
  return binding?.defs.some((definition) => {
    if (definition.type !== "ImportBinding") return false;
    if (definition.node.type === "TSImportEqualsDeclaration") {
      return matchesModule(definition.node.moduleReference.expression?.value);
    }
    if (!matchesModule(definition.parent.source.value)) return false;
    return definition.node.type === "ImportDefaultSpecifier" || definition.node.type === "ImportNamespaceSpecifier" ||
      (definition.node.type === "ImportSpecifier" && staticName(definition.node.imported) === "default");
  }) === true;
}

function isReactNamespaceExpression(sourceCode, node, matchesModule = isReactRootModule) {
  let current = node;
  while (transparentExpressions.has(current.type)) current = current.expression;
  if (isReactNamespaceBinding(sourceCode, current, matchesModule)) return true;
  if (current.type !== "MemberExpression" || memberName(current) !== "default") return false;
  return isReactNamespaceExpression(sourceCode, current.object, matchesModule);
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

/**
 * Bans effect and lifecycle escape routes in React sources. Prototype access built from arbitrary runtime strings
 * passed through parameters cannot be closed statically; that boundary is accepted. Class values reached through
 * container hops such as `[X][0]`, `holder.X`, or runtime-keyed maps are the same accepted residual. Effect-like hooks
 * from third-party libraries that are not dependencies, such as `useMount` and `useUnmount`, are not tracked; extend
 * this rule in the same PR that adds such a dependency.
 */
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
    let importsReact = false;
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
      node.params.forEach((parameter) => { patternIdentifiers(parameter, (identifier) => { checkName(identifier, true); }); });
    };
    const checkClassMember = (node) => {
      checkName(node.key, true);
      const component = containingComponentClass(node);
      if (containingDerivedClass(node) !== null && hasDynamicClassKey(node)) report(node.key);
      const name = staticName(node.key);
      if (classLifecycles.has(name) || (component !== null && isBannedClassLifecycle(name))) report(node.key);
    };
    const checkObjectMutation = (node, args, method) => {
      const target = args[0];
      const componentTarget = target !== undefined && isThisAlias(sourceCode, target) && containingDerivedClass(node) !== null;
      if (componentTarget) report(target);
      const prototypeTarget = target !== undefined && isPrototypeExpression(sourceCode, target);
      if ((method === "assign" || method === "defineProperties") && prototypeTarget && args.slice(1).some((source) => source.type !== "ObjectExpression")) report(target);
      if (method === "defineProperty") {
        const key = args[1];
        if (key === undefined) return;
        if (isBannedClassLifecycle(staticName(key)) || (prototypeTarget && (key.type === "Identifier" || staticName(key) === undefined))) report(key);
        return;
      }
      for (const source of args.slice(1)) {
        if (source.type !== "ObjectExpression") continue;
        for (const property of source.properties) {
          if (property.type === "SpreadElement") {
            if (prototypeTarget && (method === "assign" || method === "defineProperties")) report(property);
            continue;
          }
          if (property.type !== "Property") continue;
          if (isBannedClassLifecycle(staticName(property.key)) || (prototypeTarget && property.computed)) report(property.key);
        }
      }
    };
    return {
      Program(node) {
        importsReact = node.body.some((statement) =>
          statement.type === "ImportDeclaration" && statement.importKind !== "type" &&
          isReactRuntimeModule(statement.source.value) &&
          (statement.specifiers.length === 0 || statement.specifiers.some((specifier) => specifier.type !== "ImportSpecifier" || specifier.importKind !== "type"))
        );
      },
      CallExpression(node) {
        const kind = loaderCallKind(sourceCode, node.callee);
        if (kind !== undefined) {
          const source = requireSource(sourceCode, node, kind);
          if (isReactLoaderSource(source) || (source === undefined && importsReact)) report(node.callee);
        }
        if (node.callee.type === "Identifier" && hooks.has(node.callee.name) && !bindingOf(sourceCode, node.callee)?.defs.length) report(node.callee);
        for (const argument of node.arguments) {
          const value = staticStringValue(sourceCode, argument);
          if ((value === "prototype" || value === "__proto__") && !isTestDataStringAllowed(sourceCode, argument, context.filename)) report(argument);
        }
        if (isAllowedPrototypeSpyCall(sourceCode, node)) return;
        const call = resolveBuiltinCall(sourceCode, node);
        if (call !== undefined) {
          if (call.method === "getPrototypeOf" && !isPrototypeCallAllowed(sourceCode, node)) report(node);
          if (call.method === "getOwnPropertyDescriptors") report(node);
          if (call.method === "getOwnPropertyDescriptor") {
            const key = call.args[1];
            if (key === undefined || staticStringValue(sourceCode, key) === undefined || staticStringValue(sourceCode, key) === "prototype" || staticStringValue(sourceCode, key) === "__proto__") report(node);
          }
          const target = call.args[0];
          if (call.owner === "Reflect" && target !== undefined) {
            if (call.method === "get" && isPrototypeExpression(sourceCode, node)) report(node);
            const componentTarget = isThisAlias(sourceCode, target) && containingDerivedClass(node) !== null;
            if (componentTarget || isPrototypeExpression(sourceCode, target)) report(target);
          }
          if (call.owner === "Object") {
            if (call.method === "setPrototypeOf" && target !== undefined && isPrototypeExpression(sourceCode, target)) report(target);
            if (call.method === "create" && target !== undefined && isPrototypeExpression(sourceCode, target)) report(target);
            if (call.method === "assign" || call.method === "defineProperty" || call.method === "defineProperties") checkObjectMutation(node, call.args, call.method);
          }
          return;
        }
        for (const argument of node.arguments) {
          if (isPrototypeExpression(sourceCode, argument)) report(argument);
        }
      },
      AssignmentExpression(node) {
        if (node.left.type !== "MemberExpression") return;
        if (isPrototypeTarget(node.left)) report(node.left);
        const componentTarget = (node.left.object.type === "Super" || isThisAlias(sourceCode, node.left.object)) && containingDerivedClass(node) !== null;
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
        patternIdentifiers(node.id, (identifier) => { checkName(identifier, true); });
      },
      ClassDeclaration(node) { if (node.id !== null) checkName(node.id, true); },
      ClassExpression(node) { if (node.id !== null) checkName(node.id, true); },
      ArrayExpression(node) {
        for (const element of node.elements) {
          if (element !== null && isPrototypeExpression(sourceCode, element)) report(element);
        }
      },
      Property(node) {
        if (!node.computed && staticName(node.key) === "__proto__") report(node.key);
        if (node.parent.type === "ObjectPattern") {
          const patternOwner = node.parent.parent;
          const patternSource = patternOwner.type === "VariableDeclarator" ? patternOwner.init : patternOwner.type === "AssignmentExpression" ? patternOwner.right : null;
          const patternKey = node.computed ? staticStringValue(sourceCode, node.key) : staticName(node.key);
          if (patternKey === "prototype" || patternKey === "__proto__") report(node.key);
          if (node.computed && patternKey === undefined && !isParameterBinding(sourceCode, node.key) && patternSource !== null && patternSource !== undefined && isClassBinding(sourceCode, patternSource)) report(node.key);
        }
        if (isPrototypeExpression(sourceCode, node.value)) report(node.value);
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
        const prototypeString = node.value === "prototype" || node.value === "__proto__";
        const staticMemberName = node.parent.type === "MemberExpression" && node.parent.property === node;
        const computedObjectDataKey = node.parent.type === "Property" && node.parent.computed && node.parent.key === node && node.value === "__proto__";
        if (prototypeString && !staticMemberName && !computedObjectDataKey && node.parent.type !== "TSLiteralType" && !isTestDataStringAllowed(sourceCode, node, context.filename)) report(node);
        if ((hooks.has(node.value) || isBannedClassLifecycle(node.value)) && node.parent.type !== "TSLiteralType") report(node);
      },
      TemplateLiteral(node) {
        const cooked = node.expressions.length === 0 ? node.quasis[0]?.value.cooked : staticStringValue(sourceCode, node);
        const prototypeString = cooked === "prototype" || cooked === "__proto__";
        const staticMemberName = node.parent.type === "MemberExpression" && node.parent.property === node;
        const computedObjectDataKey = node.parent.type === "Property" && node.parent.computed && node.parent.key === node && cooked === "__proto__";
        if (prototypeString && !staticMemberName && !computedObjectDataKey && node.parent.type !== "TSLiteralType" && !isTestDataStringAllowed(sourceCode, node, context.filename)) report(node);
        if (node.expressions.length === 0 && (hooks.has(cooked) || isBannedClassLifecycle(cooked)) && node.parent.type !== "TSLiteralType") report(node);
      },
      MemberExpression(node) {
        if (isPrototypeMember(sourceCode, node) && !isPrototypeReadAllowed(sourceCode, node)) report(node);
        if (hasDynamicMemberKey(node) && !isParameterBinding(sourceCode, node.property) && isClassBinding(sourceCode, node.object)) report(node);
        const name = node.computed ? staticStringValue(sourceCode, node.property) ?? memberName(node) : memberName(node);
        if ((name === "getPrototypeOf" || name === "getOwnPropertyDescriptor" || name === "getOwnPropertyDescriptors") &&
          (!(isObjectExpression(sourceCode, node.object) || isReflectExpression(sourceCode, node.object)) || !isBuiltinReferenceAllowed(node))) report(node);
        if ((memberName(node) === "call" || memberName(node) === "apply")) {
          const referenced = resolveBuiltinMethod(sourceCode, node.object);
          if (referenced !== undefined && (referenced.method === "getPrototypeOf" || referenced.method === "getOwnPropertyDescriptor" || referenced.method === "getOwnPropertyDescriptors") &&
            !(node.parent.type === "CallExpression" && node.parent.callee === node)) report(node);
        }
        if (hooks.has(name) || isBannedClassLifecycle(name)) report(node.property);
        if (importedHookDeclaration.test(name ?? "") || name === "useOnValueChange") report(node.property);
        if ((name === undefined || name.startsWith("__")) && isLoadedReactNamespace(sourceCode, node.object)) report(node.property);
        const reactDomObject = isReactNamespaceExpression(sourceCode, node.object, isReactDomModule);
        if (reactDomObject && name?.startsWith("__") === true) report(node.property);
        const reactObject = isReactNamespaceExpression(sourceCode, node.object);
        if (name === undefined && reactObject) report(node);
        if (reactObject && name?.startsWith("__") === true) report(node.property);
        if (name === "default" && isReactNamespaceBinding(sourceCode, node.object) && !isMemberObject(node) && !isTypeUse(node)) report(node);
      },
      Identifier(node) {
        const resolvedBuiltin = resolveBuiltinMethod(sourceCode, node);
        const declaration = (node.parent.type === "VariableDeclarator" && node.parent.id === node) ||
          (node.parent.type === "Property" && node.parent.parent.type === "ObjectPattern" && node.parent.value === node);
        if (resolvedBuiltin !== undefined && (resolvedBuiltin.method === "getPrototypeOf" || resolvedBuiltin.method === "getOwnPropertyDescriptor" || resolvedBuiltin.method === "getOwnPropertyDescriptors") &&
          !declaration && !isBuiltinReferenceAllowed(node)) report(node);
        if (!isReactNamespaceBinding(sourceCode, node)) return;
        if (node.parent.type.startsWith("Import") || node.parent.type === "TSImportEqualsDeclaration") return;
        if (isStaticMemberUse(node) || isTypeUse(node)) return;
        if (node.parent.type === "MemberExpression" && node.parent.object === node) return;
        report(node);
      },
    };
  },
};
