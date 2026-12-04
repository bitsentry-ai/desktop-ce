import { readFileSync } from "node:fs";
import { protectedChanges } from "./protected-changes.mjs";

const approvalLabel = "checks-change";
const githubFileListLimit = 3000;

function toChangedFile(value) {
  if (typeof value !== "object" || value === null || typeof value.filename !== "string" || typeof value.status !== "string") {
    throw new Error("GitHub returned a pull request file entry without a filename or status.");
  }
  if (typeof value.previous_filename === "string") {
    return { filename: value.filename, status: value.status, previous_filename: value.previous_filename };
  }
  return { filename: value.filename, status: value.status };
}

const pages = JSON.parse(readFileSync(0, "utf8"));
if (!Array.isArray(pages)) throw new Error("Expected the slurped pages of GitHub's pull request file list on stdin.");
const files = pages.flatMap((page) => {
  if (!Array.isArray(page)) throw new Error("Expected each page of the pull request file list to be an array.");
  return page.map(toChangedFile);
});
const approved = process.env.CHECKS_CHANGE_APPROVED === "true";
const changedFileCount = Number(process.env.CHANGED_FILES_COUNT ?? files.length);
const found = protectedChanges(files);

if (changedFileCount > files.length || changedFileCount >= githubFileListLimit) {
  found.push(`GitHub lists at most ${githubFileListLimit} files per pull request, so this one could not be fully checked.`);
}

if (found.length === 0) {
  console.log("No lint, type, test or CI configuration changed, and no test was removed.");
  process.exit(0);
}

console.log(found.map((line) => `  ${line}`).join("\n"));
if (approved) {
  console.log(`These changes touch the merge checks. The "${approvalLabel}" label approves them.`);
  process.exit(0);
}
console.error(
  `This pull request changes the merge checks (listed above). An agent must not weaken them to get green. ` +
    `If the change is intended, a person adds the "${approvalLabel}" label to approve it.`,
);
process.exit(1);
