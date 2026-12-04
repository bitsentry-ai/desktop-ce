function isConditionalExpression(node) {
  return typeof node === "object" && node !== null && node.type === "ConditionalExpression";
}

/** Requires ternaries to stay on one line. */
export const noMultilineTernaryRule = {
  meta: {
    type: "suggestion",
    docs: { description: "Disallow ternaries that span multiple lines" },
    schema: [],
    messages: {
      multiline:
        "This ternary spans several lines, which is too long to read at a glance. Use an `if` with an early return, or name the two values first and keep the ternary on one line.",
    },
  },
  create(context) {
    function check(node) {
      if (!isConditionalExpression(node) || node.loc.start.line === node.loc.end.line) return;
      context.report({ node, messageId: "multiline" });
    }
    return { ConditionalExpression: check };
  },
};
