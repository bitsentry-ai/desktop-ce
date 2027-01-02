const submodules = /^packages\/(electron-trpc|connector-sdk|connectors\/[^/]+)(\/|$)/;

const checkFiles = [
  /^eslint\.config\.[cm]?[jt]s$/,
  /^scripts\/eslint\//,
  /^\.github\/actions\//,
  /^\.github\/workflows\//,
  /^\.github\/scripts\//,
  /^\.?lefthook(-local)?\.(ya?ml|toml|jsonc?)$/,
  /^package\.json$/,
  /^knip\.(json|jsonc|ts)$/,
  /^\.prettierrc/,
  /(^|\/)tsconfig[^/]*\.json$/,
  /(^|\/)(vitest|jest|playwright)\.(config|workspace)[^/]*\.([cm]?[jt]s|json)$/,
];

const testFile = /(^|\/)(__tests__\/|[^/]+\.(spec|test)\.([cm]?[jt]s|[jt]sx)$)/;

function isCheckFile(path) {
  return !submodules.test(path) && checkFiles.some((pattern) => pattern.test(path));
}

function removesTest(file) {
  if (file.status === "removed") return testFile.test(file.filename);
  if (file.status !== "renamed" || file.previous_filename === undefined) return false;
  return testFile.test(file.previous_filename) && !testFile.test(file.filename);
}

/**
 * Lists the changes in a pull request that could weaken the merge checks: edits to lint, type, test or CI
 * configuration, and deleted test files. Takes the file list from GitHub's "list pull request files" API.
 * @param {{ filename: string, status: string, previous_filename?: string }[]} files
 * @returns {string[]}
 */
export function protectedChanges(files) {
  const found = new Set();
  for (const file of files) {
    if (isCheckFile(file.filename)) found.add(`${file.status}: ${file.filename}`);
    if (file.previous_filename !== undefined && isCheckFile(file.previous_filename)) {
      found.add(`${file.status}: ${file.previous_filename} -> ${file.filename}`);
    }
    if (removesTest(file)) found.add(`test removed: ${file.previous_filename ?? file.filename}`);
  }
  return [...found];
}
