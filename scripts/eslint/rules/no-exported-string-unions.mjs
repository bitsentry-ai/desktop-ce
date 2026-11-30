function isExportNamed(node) {
  return typeof node === "object" && node !== null && node.type === "ExportNamedDeclaration";
}

function isStringLiteralType(node) {
  if (node.type === "TSUnionType") return node.types.every(isStringLiteralType);
  return node.type === "TSLiteralType" && node.literal.type === "Literal" && typeof node.literal.value === "string";
}

/** Requires exported string union aliases to derive their values from a schema or database enum. */
export const noExportedStringUnionsRule = {
  meta: {
    type: "suggestion",
    docs: { description: "Disallow exported aliases made only from string literals" },
    schema: [],
    messages: {
      stringUnion:
        "`{{name}}` spells its values as a string union, so every caller retypes the strings. Define the values once with Zod (`export const fooSchema = z.enum([\"a\", \"b\"])`), derive the type (`export type Foo = z.infer<typeof fooSchema>`) and refer to values as `fooSchema.enum.a`. If the values come from the database, use the Prisma enum. Do not use a TypeScript `enum`.",
    },
  },
  create(context) {
    function check(node) {
      if (!isExportNamed(node)) return;
      const alias = node.declaration;
      if (alias === null || alias.type !== "TSTypeAliasDeclaration") return;
      const annotation = alias.typeAnnotation;
      if (
        annotation.type !== "TSUnionType" ||
        annotation.types.length < 2 ||
        !annotation.types.every(isStringLiteralType)
      ) {
        return;
      }
      context.report({ node: alias.id, messageId: "stringUnion", data: { name: alias.id.name } });
    }
    return { ExportNamedDeclaration: check };
  },
};
