import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

import * as connectorSdk from "@bitsentry/connector-sdk";
import type { DesktopConnectorLoadError } from "./desktop-connector-registry";

const localRequirePath = typeof __filename === "string" ? __filename : path.join(process.cwd(), "package.json");
const localRequire = createRequire(localRequirePath);

export type LoadedDesktopCodeConnector = {
  connector: connectorSdk.DesktopCodeConnector;
  entryPath: string;
  connectorRoot: string;
  referenceRepositoryPath: string;
};

type LoadDesktopLocalConnectorsOptions = {
  /** The cause is for the runtime, which words it. This file must load in plain Node, so it cannot import that helper. */
  onError?: (error: DesktopConnectorLoadError & { cause: unknown }) => void;
};

function resolveWorkspaceRoot(): string {
  let workspaceRoot = process.cwd();
  let currentDirectory = process.cwd();

  while (true) {
    if (fs.existsSync(path.join(currentDirectory, "pnpm-workspace.yaml"))) {
      workspaceRoot = currentDirectory;
      break;
    }

    const parentDirectory = path.dirname(currentDirectory);
    if (parentDirectory === currentDirectory) {
      break;
    }

    currentDirectory = parentDirectory;
  }

  return workspaceRoot;
}

/** Runs a connector file and checks what it exports. The installer uses it too, so what installs also loads. */
export function readConnectorFile(entryPath: string): connectorSdk.DesktopCodeConnector {
  Reflect.deleteProperty(localRequire.cache, localRequire.resolve(entryPath));
  const connector = readConnectorExport(localRequire(entryPath));
  try {
    connectorSdk.assertConnectorPersistenceContract(connector);
  } catch (error) {
    // The SDK gives only a bare code here.
    throw new Error("metadata.persistence: The connection settings of this connector are not complete", { cause: error });
  }
  return connector;
}

function readConnectorExport(moduleExports: unknown): connectorSdk.DesktopCodeConnector {
  if (moduleExports !== null && typeof moduleExports === "object") {
    for (const key of ["default", "connector"] as const) {
      const value = (moduleExports as { default?: unknown; connector?: unknown })[key];
      if (value !== undefined) return connectorSdk.desktopCodeConnectorSchema.parse(value);
    }
  }

  return connectorSdk.desktopCodeConnectorSchema.parse(moduleExports);
}

function isEmptyFolder(directory: string): boolean {
  try {
    return fs.readdirSync(directory).length === 0;
  } catch {
    return false;
  }
}

function findConnectorEntryPath(directory: string, entryName: string, connectorDirectories: string[]): string | undefined {
  const candidateEntryPaths = [
    path.join(directory, entryName, "connector.js"),
    path.join(directory, entryName, "dist", "connector.js"),
  ];
  const existing = candidateEntryPaths.find((entryPath) => fs.existsSync(entryPath));
  if (existing !== undefined) return existing;
  // An install that stopped halfway leaves an empty folder. Any other folder without a connector file is not ours.
  const folder = path.resolve(directory, entryName);
  const isConnectorDirectory = connectorDirectories.some((other) => path.resolve(other) === folder);
  return !isConnectorDirectory && isEmptyFolder(folder) ? candidateEntryPaths[0] : undefined;
}

function collectConnectorEntryPaths(directory: string, connectorDirectories: string[]): string[] {
  if (!fs.existsSync(directory)) {
    return [];
  }

  const entries = fs.readdirSync(directory, { withFileTypes: true });
  const connectorEntries: string[] = [];

  for (const entry of entries) {
    if (entry.name === "node_modules" || entry.name === ".git") {
      continue;
    }

    if (entry.isDirectory()) {
      const connectorEntryPath = findConnectorEntryPath(directory, entry.name, connectorDirectories);
      if (connectorEntryPath !== undefined) {
        connectorEntries.push(connectorEntryPath);
      }
      continue;
    }

    if (entry.isFile() && entry.name.endsWith(".connector.js")) {
      connectorEntries.push(path.join(directory, entry.name));
    }
  }

  connectorEntries.sort((left, right) => left.localeCompare(right));
  return connectorEntries;
}

function loadConnectorEntry(entryPath: string, workspaceRoot: string): LoadedDesktopCodeConnector {
  const connectorRoot = path.dirname(entryPath);
  const relativeConnectorRoot = path.relative(workspaceRoot, connectorRoot);

  if (!fs.existsSync(entryPath)) throw new Error("The file connector.js is missing.");
  const connector = readConnectorFile(entryPath);
  let referenceRepositoryPath = relativeConnectorRoot;
  if (connector.referenceRepositoryPath !== undefined) {
    referenceRepositoryPath = connector.referenceRepositoryPath;
  } else if (relativeConnectorRoot.startsWith("..")) {
    referenceRepositoryPath = connectorRoot;
  }

  return {
    connector,
    entryPath,
    connectorRoot,
    referenceRepositoryPath,
  };
}

export function loadDesktopLocalConnectors(
  directories: string[],
  options?: LoadDesktopLocalConnectorsOptions,
): LoadedDesktopCodeConnector[] {
  const connectors: LoadedDesktopCodeConnector[] = [];
  const workspaceRoot = resolveWorkspaceRoot();

  for (const directory of directories) {
    for (const entryPath of collectConnectorEntryPaths(directory, directories)) {
      try {
        connectors.push(loadConnectorEntry(entryPath, workspaceRoot));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        options?.onError?.({ entryPath, message, cause: error });
        console.error(
          `[desktop-connector-loader] Failed to load connector at ${entryPath}: ${message}`,
        );
      }
    }
  }

  return connectors;
}
