/* License: Rule logic from @nkzw/oxlint-config (MIT, Christoph Nakazawa), adapted from dmmulroy/anti-slop (MIT, Dillon Mulroy). Messages rewritten for BitSentry. */
import sourcePlugin from "@nkzw/oxlint-config/quality/index.js";

const messages = new Map([
  [
    "no-chained-type-assertions",
    {
      chained:
        "Two type casts in a row (like `as unknown as T`) switch off type checking for this value. Keep the real type, or check the value with a Zod schema or a type guard and use the result.",
    },
  ],
  [
    "no-widen-then-assert",
    {
      widenThenAssert:
        "`{{name}}` is declared with a wider type and later cast back to a narrower one. Declare it with the precise type from the start, or check it once with a Zod schema or a type guard.",
    },
  ],
  [
    "no-unknown-returns",
    {
      unknownReturn:
        "This function's return type exposes `unknown`, so every caller has to guess the type. Check the value inside the function with a Zod schema or a type guard and return a named type.",
    },
  ],
  [
    "no-known-value-widening",
    {
      widening:
        "The {{target}} type on {{subject}} throws away a type TypeScript already knows. Remove the annotation and let TypeScript infer it, use `satisfies` to check it, or use a named type.",
    },
  ],
  [
    "no-unsafe-dictionary-type",
    {
      unsafeDictionary:
        "This map's values are typed {{value}}, so code that reads them gets no checked type. Name the real shape with a Zod schema or a named type, or take `unknown` and check it with a guard such as `isRecord` from scripts/json-guards.ts.",
    },
  ],
  [
    "no-reduce-accumulator-copy",
    {
      accumulatorCopy:
        "This reducer copies its accumulator, which gets slow as the array grows. Create the accumulator once, push or assign into it and return it, or use `flatMap` or a `for...of` loop.",
    },
  ],
  [
    "no-object-parameters",
    {
      objectParameter:
        "The type of parameter `{{parameter}}` includes `object`, which tells callers nothing. Use a named type, and check outside data with a Zod schema before calling this function.",
    },
  ],
  [
    "no-reflect-apply",
    {
      reflectApply:
        "`Reflect.apply` hides which function runs and what it takes. Call the function directly with its real type, keeping the same `this` (use `fn.call(receiver, ...args)` when there is one).",
    },
  ],
  [
    "no-reflect-get",
    {
      reflectGet:
        "`Reflect.get` reads a property without type checking. Read the property directly, or check outside data with a Zod schema first and read the checked value. If it passes a receiver for a getter, keep that behavior.",
    },
  ],
]);

const walkedAsts = new WeakSet();
const nullableTypeAnnotations = new Set(["TSIndexSignature", "TSMappedType"]);

function isRecord(value) {
  return typeof value === "object" && value !== null;
}

function prepareNode(node, visitorKeys) {
  if (!isRecord(node) || typeof node.type !== "string" || !Array.isArray(node.range)) return;
  node.start = node.range[0];
  node.end = node.range[1];
  if (nullableTypeAnnotations.has(node.type) && node.typeAnnotation === undefined) {
    node.typeAnnotation = null;
  }
  for (const key of visitorKeys[node.type] ?? []) {
    const child = node[key];
    if (Array.isArray(child)) {
      for (const item of child) prepareNode(item, visitorKeys);
    } else {
      prepareNode(child, visitorKeys);
    }
  }
}

function prepareAst(sourceCode) {
  if (walkedAsts.has(sourceCode.ast)) return;
  walkedAsts.add(sourceCode.ast);
  prepareNode(sourceCode.ast, sourceCode.visitorKeys);
}

function isTypePredicateTarget(node) {
  let current = node;
  while (isRecord(current)) {
    if (current.type === "TSTypePredicate") return true;
    current = current.parent;
  }
  return false;
}

function qualityContext(name, context) {
  if (name !== "no-unsafe-dictionary-type") return context;
  return {
    sourceCode: context.sourceCode,
    report(descriptor) {
      if ("node" in descriptor && isTypePredicateTarget(descriptor.node)) return;
      context.report(descriptor);
    },
  };
}

const rules = {};
for (const [name, rule] of Object.entries(sourcePlugin.rules)) {
  const ruleMessages = messages.get(name);
  if (ruleMessages === undefined) continue;
  rules[name] = {
    meta: { ...rule.meta, messages: ruleMessages },
    create(context) {
      prepareAst(context.sourceCode);
      return rule.createOnce(qualityContext(name, context));
    },
  };
}

/** Adapts the Oxlint quality rules BitSentry uses to ESLint and supplies BitSentry's messages. */
export const qualityPlugin = { rules };
