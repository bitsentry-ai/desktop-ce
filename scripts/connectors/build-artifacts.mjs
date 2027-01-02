#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rm, rename, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

import * as esbuild from "esbuild";

const require = createRequire(import.meta.url);
const workspaceRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const connectorPackagesRoot = path.join(workspaceRoot, "packages", "connectors");
const artifactRoot = path.join(workspaceRoot, "build", "connectors");
const tempArtifactRoot = path.join(artifactRoot, ".tmp");
const fromReleases = process.argv.includes("--from-releases");
const {
  assertConnectorPersistenceContract,
  assertSupportedConnectorContractVersion,
  desktopCodeConnectorSchema,
  toConnectorDescriptor,
} = require(
  path.join(workspaceRoot, "packages/connector-sdk/dist/index.js"),
);

function readExportedConnector(moduleExports) {
  if (
    moduleExports !== null &&
    typeof moduleExports === "object" &&
    "connector" in moduleExports
  ) {
    return moduleExports.connector;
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
    throw new Error(`Connector artifact is missing ${fieldName}.`);
  }

  return value.trim();
}

function yamlString(value) {
  return JSON.stringify(value);
}

async function listConnectorPackageDirectories() {
  const entries = await readdir(connectorPackagesRoot, { withFileTypes: true });
  const directories = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }

    const connectorDirectory = path.join(connectorPackagesRoot, entry.name);
    const connectorEntry = path.join(connectorDirectory, "src", "connector.ts");
    try {
      const connectorEntryStat = await stat(connectorEntry);
      if (connectorEntryStat.isFile()) {
        directories.push(connectorDirectory);
      }
    } catch {
      // Ignore package-like folders that are not connector packages.
    }
  }

  return directories.sort((left, right) => left.localeCompare(right));
}

async function downloadReleasedConnector(connectorDirectory, outfile) {
  const name = path.basename(connectorDirectory);
  const { version } = JSON.parse(await readFile(path.join(connectorDirectory, "package.json"), "utf8"));
  const repositoryUrl = `https://github.com/bitsentry-ai/bitsentry-connector-${name}`;
  const git = (...args) => execFileSync("git", args, { cwd: connectorDirectory, encoding: "utf8" }).trim();
  const taggedCommit = git("ls-remote", repositoryUrl, `refs/tags/v${version}`, `refs/tags/v${version}^{}`)
    .split("\n").at(-1).split("\t")[0];
  if (taggedCommit !== git("rev-parse", "HEAD")) {
    throw new Error(`Connector ${name} is not pinned to its release v${version}. Release it in its own repository first.`);
  }

  const artifactUrl = `${repositoryUrl}/releases/download/v${version}/${name}.connector.js`;
  const response = await fetch(artifactUrl);
  if (!response.ok) {
    throw new Error(`Connector ${name} could not be downloaded from ${artifactUrl} (${String(response.status)}).`);
  }
  await writeFile(outfile, Buffer.from(await response.arrayBuffer()));
  return artifactUrl;
}

async function bundleConnector(connectorDirectory, outfile) {
  await esbuild.build({
    entryPoints: [path.join(connectorDirectory, "src", "connector.ts")],
    outfile,
    bundle: true,
    platform: "node",
    format: "cjs",
    target: ["node22"],
    sourcemap: false,
    // ssh2 can use this native module when present, but it is optional and is
    // not shipped with standalone connector artifacts.
    external: ["cpu-features"],
    legalComments: "none",
    logLevel: "silent",
  });
}

async function buildConnectorArtifact(connectorDirectory) {
  const packageName = path.basename(connectorDirectory);
  const tempArtifactPath = path.join(tempArtifactRoot, `${packageName}.connector.js`);
  const releaseUrl = fromReleases
    ? await downloadReleasedConnector(connectorDirectory, tempArtifactPath)
    : await bundleConnector(connectorDirectory, tempArtifactPath);

  const modulePath = require.resolve(tempArtifactPath);
  Reflect.deleteProperty(require.cache, modulePath);
  const connector = desktopCodeConnectorSchema.parse(readExportedConnector(require(modulePath)));
  assertConnectorPersistenceContract(connector);
  assertSupportedConnectorContractVersion(toConnectorDescriptor(connector));
  const connectorId = readNonEmptyString(connector?.id, "id");
  const description = readNonEmptyString(connector?.description, "description");
  const artifactBytes = await readFile(tempArtifactPath);
  const sha256 = createHash("sha256").update(artifactBytes).digest("hex");
  const artifactName = `${connectorId}.connector.js`;
  const artifactPath = path.join(artifactRoot, artifactName);

  await rename(tempArtifactPath, artifactPath);

  return {
    connectorId,
    description,
    artifactUrl: releaseUrl ?? `./${artifactName}`,
    sha256,
  };
}

function renderIndex(entries) {
  const lines = ["connectors:"];

  for (const entry of entries) {
    lines.push(`  ${entry.connectorId}:`);
    lines.push(`    description: ${yamlString(entry.description)}`);
    lines.push(`    artifactUrl: ${yamlString(entry.artifactUrl)}`);
    lines.push(`    sha256: ${yamlString(entry.sha256)}`);
  }

  lines.push("");
  return lines.join("\n");
}

async function main() {
  await rm(artifactRoot, { recursive: true, force: true });
  await mkdir(tempArtifactRoot, { recursive: true });

  try {
    const connectorDirectories = await listConnectorPackageDirectories();
    const entries = [];

    for (const connectorDirectory of connectorDirectories) {
      entries.push(await buildConnectorArtifact(connectorDirectory));
    }

    for (const required of ["itop", "outline"]) {
      if (!entries.some((entry) => entry.connectorId === required)) {
        throw new Error(`Required chat connector ${required} is missing; initialize its submodule before building.`);
      }
    }
    await writeFile(path.join(artifactRoot, "index.yaml"), renderIndex(entries));

    process.stdout.write(
      `Built ${String(entries.length)} connector artifacts in ${path.relative(
        workspaceRoot,
        artifactRoot,
      )}\n`,
    );
  } finally {
    await rm(tempArtifactRoot, { recursive: true, force: true });
  }
}

await main();
