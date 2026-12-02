import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import tseslint from "typescript-eslint";

const git = process.platform === "win32" ? "git.exe" : "/usr/bin/git";
const files = execFileSync(git, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
  encoding: "utf8",
}).split("\0");
const directive = /^(?:eslint(?:-disable(?:-next-line|-line)?|-enable|-env)?|globals?|exported)(?:\s|$)/;
const suppressionFlag = /--(?:suppress-all|suppress-rule|prune-suppressions|suppressions-location|pass-on-unpruned-suppressions)\b/;
const lefthook = /^\.?lefthook(?:-local)?\.(?:ya?ml|toml|jsonc?)$/;
const problems = [];

for (const file of files) {
  if (!file || !existsSync(file)) continue;
  const name = path.basename(file);
  if (name === "eslint-suppressions.json") {
    problems.push(`${file}: remove the ESLint suppression file and fix the violations.`);
  } else if (name === "package.json" || lefthook.test(name) || /^\.github\/workflows\/.*\.ya?ml$/.test(file)) {
    const flag = readFileSync(file, "utf8").match(suppressionFlag);
    if (flag) problems.push(`${file}: remove ${flag[0]} and fix the violations.`);
  } else if (/\.(?:[cm]?[jt]s|[jt]sx)$/.test(file)) {
    const source = readFileSync(file, "utf8");
    if (!/eslint|global|exported/.test(source)) continue;
    const { ast } = tseslint.parser.parseForESLint(source, { filePath: file, comment: true, loc: true });
    for (const comment of ast.comments) {
      if (directive.test(comment.value.trimStart())) {
        problems.push(`${file}:${comment.loc.start.line}: remove the inline lint directive and fix the violations.`);
      }
    }
  }
}

if (problems.length > 0) {
  console.error(problems.join("\n"));
  process.exitCode = 1;
}
