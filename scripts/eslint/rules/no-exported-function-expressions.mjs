function isExportNamed(node) {
  return typeof node === "object" && node !== null && node.type === "ExportNamedDeclaration";
}

function isFunctionValue(node) {
  return node !== null && (node.type === "ArrowFunctionExpression" || node.type === "FunctionExpression");
}

/** Requires directly exported function values to use function declarations. */
export const noExportedFunctionExpressionsRule = {
  meta: {
    type: "suggestion",
    docs: { description: "Require exported functions to use function declarations" },
    schema: [],
    messages: {
      declaration:
        "Write exported functions as declarations: `export function {{name}}(...) { ... }` instead of `export const {{name}} = ...`. Keep the same parameters, return type and async.",
    },
  },
  create(context) {
    function check(node) {
      if (!isExportNamed(node)) return;
      const declaration = node.declaration;
      if (declaration === null || declaration.type !== "VariableDeclaration" || declaration.kind !== "const") return;
      for (const declarator of declaration.declarations) {
        if (
          declarator.id.type !== "Identifier" ||
          declarator.id.typeAnnotation !== undefined ||
          !isFunctionValue(declarator.init)
        ) {
          continue;
        }
        context.report({
          node: declarator.id,
          messageId: "declaration",
          data: { name: declarator.id.name },
        });
      }
    }
    return { ExportNamedDeclaration: check };
  },
};
