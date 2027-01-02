import fs from "node:fs";
import path from "node:path";

export function isTestFile(filePath) {
  return (
    /\.(test|spec)\.tsx?$/.test(filePath) ||
    filePath.includes(`${path.sep}__tests__${path.sep}`) ||
    filePath.endsWith(".d.ts")
  );
}

/** A damaged file stops the script: read as empty, it would be written back without its translations. */
export function readJsonIfExists(p) {
  return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, "utf8") || "{}") : {};
}

export function writeJson(p, obj) {
  const sorted = {};
  for (const k of Object.keys(obj).sort()) sorted[k] = obj[k];
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(sorted, null, 2) + "\n", "utf8");
}

export function collectFiles(roots, pattern) {
  /** @type {string[]} */
  const out = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name === "node_modules" || e.name === "dist" || e.name.startsWith(".")) continue;
        walk(full);
      } else if (e.isFile() && pattern.test(e.name)) {
        out.push(full);
      }
    }
  };
  for (const root of roots) walk(root);
  return out;
}
