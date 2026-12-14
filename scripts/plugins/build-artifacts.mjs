#!/usr/bin/env node

import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rm, rename, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

import * as esbuild from "esbuild";
import ts from "typescript";

const require = createRequire(import.meta.url);
const workspaceRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const pluginPackagesRoot = path.join(workspaceRoot, "packages", "plugins");
const artifactRoot = path.join(workspaceRoot, "build", "plugins");
const tempArtifactRoot = path.join(artifactRoot, ".tmp");
const {
  assertPluginPersistenceContract,
  assertSupportedPluginContractVersion,
  desktopCodePluginSchema,
  toPluginDescriptor,
} = require(
  path.join(workspaceRoot, "packages/plugin-sdk/dist/index.js"),
);

function readExportedPlugin(moduleExports) {
  if (
    moduleExports !== null &&
    typeof moduleExports === "object" &&
    "plugin" in moduleExports
  ) {
    return moduleExports.plugin;
  }

  if (
    moduleExports !== null &&
    typeof moduleExports === "object" &&
    "default" in moduleExports
  ) {
    return moduleExports.default;
  }

  return moduleExports;
}

function readNonEmptyString(value, fieldName) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`Plugin artifact is missing ${fieldName}.`);
  }

  return value.trim();
}

function yamlString(value) {
  return JSON.stringify(value);
}

function artifactUrlFor(artifactName) {
  const baseUrl = process.env.PLUGIN_ARTIFACT_BASE_URL?.trim();
  if (baseUrl === undefined || baseUrl.length === 0) {
    return `./${artifactName}`;
  }

  const parsedBaseUrl = new URL(baseUrl);
  if (parsedBaseUrl.protocol !== "https:") {
    throw new Error("PLUGIN_ARTIFACT_BASE_URL must use HTTPS.");
  }

  return `${baseUrl.replace(/\/+$/, "")}/${artifactName}`;
}

async function listPluginPackageDirectories() {
  const entries = await readdir(pluginPackagesRoot, { withFileTypes: true });
  const directories = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }

    const pluginDirectory = path.join(pluginPackagesRoot, entry.name);
    const pluginEntry = path.join(pluginDirectory, "src", "plugin.ts");
    try {
      const pluginEntryStat = await stat(pluginEntry);
      if (pluginEntryStat.isFile()) {
        directories.push(pluginDirectory);
      }
    } catch {
      // Ignore package-like folders that are not plugin packages.
    }
  }

  return directories.sort((left, right) => left.localeCompare(right));
}

const PLUGIN_SDK_ESM_SCHEMA_FILE_PATTERN =
  /@bitsentry[\\/]+plugin-sdk[\\/]+dist[\\/]+esm[\\/]+(?:index|persistence)\.js$/;

const treeShakePluginSdkSchemas = {
  name: "tree-shake-plugin-sdk-schemas",
  setup(build) {
    build.onResolve({ filter: /^zod$/ }, async (args) => {
      if (
        args.pluginData?.skipSdkZodResolve === true ||
        !PLUGIN_SDK_ESM_SCHEMA_FILE_PATTERN.test(args.importer)
      ) {
        return null;
      }
      const resolved = await build.resolve(args.path, {
        importer: args.importer,
        resolveDir: args.resolveDir,
        kind: args.kind,
        pluginData: { skipSdkZodResolve: true },
      });
      if (resolved.errors.length > 0) {
        return { errors: resolved.errors };
      }
      return { path: resolved.path, sideEffects: false };
    });

    build.onLoad({ filter: PLUGIN_SDK_ESM_SCHEMA_FILE_PATTERN }, async (args) => {
      const source = await readFile(args.path, "utf8");
      const sourceFile = ts.createSourceFile(
        args.path,
        source,
        ts.ScriptTarget.Latest,
        true,
      );
      const edits = [];
      for (const statement of sourceFile.statements) {
        if (!ts.isVariableStatement(statement)) {
          continue;
        }
        for (const declaration of statement.declarationList.declarations) {
          if (!declaration.initializer || !ts.isIdentifier(declaration.name)) {
            continue;
          }
          if (
            declaration.name.text.endsWith("Schema") ||
            ts.isNewExpression(declaration.initializer)
          ) {
            edits.push({
              start: declaration.initializer.getStart(sourceFile),
              end: declaration.initializer.getEnd(),
            });
          }
        }
      }
      let contents = source;
      for (const edit of edits.reverse()) {
        const expr = contents.slice(edit.start, edit.end);
        contents = `${contents.slice(0, edit.start)}/* @__PURE__ */ (() => (${expr}))()${contents.slice(edit.end)}`;
      }
      return { contents, loader: "js" };
    });
  },
};

async function buildPluginArtifact(pluginDirectory) {
  const packageName = path.basename(pluginDirectory);
  const tempArtifactPath = path.join(tempArtifactRoot, `${packageName}.plugin.js`);

  await esbuild.build({
    entryPoints: [path.join(pluginDirectory, "src", "plugin.ts")],
    outfile: tempArtifactPath,
    bundle: true,
    platform: "node",
    format: "cjs",
    target: ["node22"],
    sourcemap: false,
    // ssh2 can use this native module when present, but it is optional and is
    // not shipped with standalone plugin artifacts.
    external: ["cpu-features"],
    legalComments: "none",
    logLevel: "silent",
    plugins: [treeShakePluginSdkSchemas],
  });

  const modulePath = require.resolve(tempArtifactPath);
  Reflect.deleteProperty(require.cache, modulePath);
  const plugin = desktopCodePluginSchema.parse(readExportedPlugin(require(modulePath)));
  assertPluginPersistenceContract(plugin);
  assertSupportedPluginContractVersion(toPluginDescriptor(plugin));
  const pluginId = readNonEmptyString(plugin?.id, "id");
  const description = readNonEmptyString(plugin?.description, "description");
  const artifactBytes = await readFile(tempArtifactPath);
  const sha256 = createHash("sha256").update(artifactBytes).digest("hex");
  const artifactName = `${pluginId}.plugin.js`;
  const artifactPath = path.join(artifactRoot, artifactName);

  await rename(tempArtifactPath, artifactPath);

  return {
    pluginId,
    description,
    artifactName,
    sha256,
  };
}

function renderIndex(entries) {
  const lines = ["plugins:"];

  for (const entry of entries) {
    lines.push(`  ${entry.pluginId}:`);
    lines.push(`    description: ${yamlString(entry.description)}`);
    lines.push(`    artifactUrl: ${yamlString(artifactUrlFor(entry.artifactName))}`);
    lines.push(`    sha256: ${yamlString(entry.sha256)}`);
  }

  lines.push("");
  return lines.join("\n");
}

async function main() {
  await rm(artifactRoot, { recursive: true, force: true });
  await mkdir(tempArtifactRoot, { recursive: true });

  try {
    const pluginDirectories = await listPluginPackageDirectories();
    const entries = [];

    for (const pluginDirectory of pluginDirectories) {
      entries.push(await buildPluginArtifact(pluginDirectory));
    }

    for (const required of ["itop", "outline"]) {
      if (!entries.some((entry) => entry.pluginId === required)) {
        throw new Error(`Required chat plugin ${required} is missing; initialize its submodule before building.`);
      }
    }
    await writeFile(path.join(artifactRoot, "index.yaml"), renderIndex(entries));

    process.stdout.write(
      `Built ${String(entries.length)} plugin artifacts in ${path.relative(
        workspaceRoot,
        artifactRoot,
      )}\n`,
    );
  } finally {
    await rm(tempArtifactRoot, { recursive: true, force: true });
  }
}

await main();
