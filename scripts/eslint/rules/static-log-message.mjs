const logMethods = new Set(["log", "error", "warn", "debug", "verbose", "fatal", "info", "silly"]);

function isRecord(value) {
  return typeof value === "object" && value !== null;
}

function isProgram(node) {
  return isRecord(node) && node.type === "Program";
}

function isCallExpression(node) {
  return isRecord(node) && node.type === "CallExpression";
}

function addElectronLogImports(statement, importedNames) {
  const source = statement.source.value;
  if (source !== "electron-log" && !source.startsWith("electron-log/")) return false;
  for (const specifier of statement.specifiers) importedNames.add(specifier.local.name);
  return true;
}

function hasLoggingImports(program, importedNames) {
  let found = false;
  for (const statement of program.body) {
    if (statement.type !== "ImportDeclaration") continue;
    if (addElectronLogImports(statement, importedNames)) found = true;
  }
  return found;
}

function memberName(member) {
  if (member.computed || member.property.type !== "Identifier") return undefined;
  return member.property.name;
}

function isLoggerName(name, importedNames) {
  return importedNames.has(name) || name === "logger" || name === "log" || name.endsWith("Logger");
}

function isLoggerObject(node, importedNames) {
  if (node.type === "TSNonNullExpression") return isLoggerObject(node.expression, importedNames);
  if (node.type === "NewExpression") return node.callee.type === "Identifier" && importedNames.has(node.callee.name);
  if (node.type === "Identifier") return isLoggerName(node.name, importedNames);
  if (node.type === "MemberExpression") {
    const name = memberName(node);
    return name !== undefined && isLoggerName(name, importedNames);
  }
  if (node.type !== "CallExpression" || node.callee.type !== "MemberExpression") return false;
  return memberName(node.callee) === "scope" && isLoggerObject(node.callee.object, importedNames);
}

function isLoggingCall(node, importedNames) {
  if (node.callee.type !== "MemberExpression") return false;
  const method = memberName(node.callee);
  return method !== undefined && logMethods.has(method) && isLoggerObject(node.callee.object, importedNames);
}

function isStaticStringConcatenation(node) {
  if (node.type === "Literal") return typeof node.value === "string";
  if (node.type === "TemplateLiteral") return node.expressions.length === 0;
  if (node.type !== "BinaryExpression" || node.operator !== "+") return false;
  return isStaticStringConcatenation(node.left) && isStaticStringConcatenation(node.right);
}

function hasDynamicMessage(argument) {
  if (argument === undefined) return false;
  if (argument.type === "TemplateLiteral") return argument.expressions.length > 0;
  if (argument.type !== "BinaryExpression" || argument.operator !== "+") return false;
  return !isStaticStringConcatenation(argument);
}

/** Requires fixed log messages and separate data arguments for electron-log calls. */
export const staticLogMessageRule = {
  meta: {
    type: "problem",
    docs: { description: "Require fixed log messages with data passed separately" },
    schema: [],
    messages: {
      dynamicMessage:
        "Log messages must be a fixed string so logs can be searched and grouped. For the NestJS Logger, pass one object: `this.logger.warn({ message: \"Runbook step failed\", runbookId, step })`, and for errors `this.logger.error({ message: \"Runbook step failed\", runbookId }, error.stack)`. For electron-log, keep the message fixed and pass values after it: `log.warn(\"Runbook step failed\", { runbookId })`.",
    },
  },
  create(context) {
    const importedNames = new Set();
    let enabled = false;
    function setup(node) {
      if (!isProgram(node)) return;
      enabled = hasLoggingImports(node, importedNames);
    }
    function check(node) {
      if (!enabled || !isCallExpression(node) || !isLoggingCall(node, importedNames) || !hasDynamicMessage(node.arguments[0])) {
        return;
      }
      context.report({ node: node.arguments[0], messageId: "dynamicMessage" });
    }
    return { Program: setup, CallExpression: check };
  },
};
