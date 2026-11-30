import path from "node:path";

function isRecord(value) {
  return typeof value === "object" && value !== null;
}

function isProgram(node) {
  return isRecord(node) && node.type === "Program";
}

function isFunctionValue(node) {
  return node !== null && (node.type === "ArrowFunctionExpression" || node.type === "FunctionExpression");
}

function isTypeDeclaration(node) {
  return node.type === "TSTypeAliasDeclaration" || node.type === "TSInterfaceDeclaration";
}

function collectDefaultExport(statement, exports) {
  const declaration = statement.declaration;
  if (isTypeDeclaration(declaration)) return;
  if (declaration.type === "FunctionDeclaration" && declaration.id !== null) {
    exports.push({ node: declaration.id, functionName: declaration.id.name });
    return;
  }
  exports.push({ node: statement });
}

function collectVariableExports(declaration, exports) {
  for (const declarator of declaration.declarations) {
    if (declarator.id.type === "Identifier" && isFunctionValue(declarator.init)) {
      exports.push({ node: declarator.id, functionName: declarator.id.name });
    } else {
      exports.push({ node: declarator });
    }
  }
}

function collectNamedDeclaration(declaration, exports) {
  if (isTypeDeclaration(declaration)) return;
  if (declaration.type === "FunctionDeclaration") {
    if (declaration.id === null) {
      exports.push({ node: declaration });
    } else {
      exports.push({ node: declaration.id, functionName: declaration.id.name });
    }
    return;
  }
  if (declaration.type === "VariableDeclaration") {
    collectVariableExports(declaration, exports);
    return;
  }
  exports.push({ node: declaration });
}

function collectExports(statement, exports) {
  if (statement.type === "ExportAllDeclaration") {
    if (statement.exportKind !== "type") exports.push({ node: statement }, { node: statement });
    return;
  }
  if (statement.type === "ExportDefaultDeclaration") {
    collectDefaultExport(statement, exports);
    return;
  }
  if (statement.type !== "ExportNamedDeclaration" || statement.exportKind === "type") return;
  if (statement.declaration === null) {
    for (const specifier of statement.specifiers) {
      if (specifier.exportKind !== "type") exports.push({ node: specifier });
    }
    return;
  }
  collectNamedDeclaration(statement.declaration, exports);
}

function normalize(name) {
  return name.replace(/[-_]/g, "").toLowerCase();
}

/** Requires a file with one exported function to be named after that function. */
export const filenameMatchesExportRule = {
  meta: {
    type: "suggestion",
    docs: { description: "Require a single exported function to match its filename" },
    schema: [],
    messages: {
      mismatch:
        "This file's only export is `{{name}}`, but the file is named `{{file}}`. Rename the file after the export, keeping the folder's naming style (for example `my-helper.ts` or `MyHelper.tsx`) and any role suffix such as `.service.ts`.",
    },
  },
  create(context) {
    function check(node) {
      if (!isProgram(node)) return;
      const filename = path.basename(context.filename);
      const file = filename.split(".")[0];
      if (file === "index") return;
      const exports = [];
      for (const statement of node.body) collectExports(statement, exports);
      if (exports.length !== 1) return;
      const onlyExport = exports[0];
      if (onlyExport.functionName === undefined) return;
      if (normalize(onlyExport.functionName) === normalize(file)) return;
      context.report({
        node: onlyExport.node,
        messageId: "mismatch",
        data: { name: onlyExport.functionName, file },
      });
    }
    return { Program: check };
  },
};
