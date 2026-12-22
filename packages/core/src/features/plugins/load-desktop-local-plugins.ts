import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

import * as pluginSdk from "@bitsentry/plugin-sdk";
import type { DesktopPluginLoadError } from "./desktop-plugin-registry";

const localRequirePath = typeof __filename === "string" ? __filename : path.join(process.cwd(), "package.json");
const localRequire = createRequire(localRequirePath);

export type LoadedDesktopCodePlugin = {
  plugin: pluginSdk.DesktopCodePlugin;
  entryPath: string;
  pluginRoot: string;
  referenceRepositoryPath: string;
};

type LoadDesktopLocalPluginsOptions = {
  /** The cause is for the runtime, which words it. This file must load in plain Node, so it cannot import that helper. */
  onError?: (error: DesktopPluginLoadError & { cause: unknown }) => void;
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

/** Runs a plugin file and checks what it exports. The installer uses it too, so what installs also loads. */
export function readPluginFile(entryPath: string): pluginSdk.DesktopCodePlugin {
  Reflect.deleteProperty(localRequire.cache, localRequire.resolve(entryPath));
  const plugin = readPluginExport(localRequire(entryPath));
  try {
    pluginSdk.assertPluginPersistenceContract(plugin);
  } catch (error) {
    // The SDK gives only a bare code here.
    throw new Error("metadata.persistence: The connection settings of this plugin are not complete", { cause: error });
  }
  return plugin;
}

function readPluginExport(moduleExports: unknown): pluginSdk.DesktopCodePlugin {
  if (
    moduleExports !== null &&
    typeof moduleExports === "object" &&
    "default" in moduleExports
  ) {
    const defaultExport = (moduleExports as { default?: unknown }).default;
    if (defaultExport !== undefined) {
      return pluginSdk.desktopCodePluginSchema.parse(defaultExport);
    }
  }

  if (
    moduleExports !== null &&
    typeof moduleExports === "object" &&
    "plugin" in moduleExports
  ) {
    const namedExport = (moduleExports as { plugin?: unknown }).plugin;
    if (namedExport !== undefined) {
      return pluginSdk.desktopCodePluginSchema.parse(namedExport);
    }
  }

  return pluginSdk.desktopCodePluginSchema.parse(moduleExports);
}

function isEmptyFolder(directory: string): boolean {
  try {
    return fs.readdirSync(directory).length === 0;
  } catch {
    return false;
  }
}

function findPluginEntryPath(directory: string, entryName: string, pluginDirectories: string[]): string | undefined {
  const candidateEntryPaths = [
    path.join(directory, entryName, "plugin.js"),
    path.join(directory, entryName, "dist", "plugin.js"),
  ];
  const existing = candidateEntryPaths.find((entryPath) => fs.existsSync(entryPath));
  if (existing !== undefined) return existing;
  // An install that stopped halfway leaves an empty folder. Any other folder without a plugin file is not ours.
  const folder = path.resolve(directory, entryName);
  const isPluginDirectory = pluginDirectories.some((other) => path.resolve(other) === folder);
  return !isPluginDirectory && isEmptyFolder(folder) ? candidateEntryPaths[0] : undefined;
}

function collectPluginEntryPaths(directory: string, pluginDirectories: string[]): string[] {
  if (!fs.existsSync(directory)) {
    return [];
  }

  const entries = fs.readdirSync(directory, { withFileTypes: true });
  const pluginEntries: string[] = [];

  for (const entry of entries) {
    if (entry.name === "node_modules" || entry.name === ".git") {
      continue;
    }

    if (entry.isDirectory()) {
      const pluginEntryPath = findPluginEntryPath(directory, entry.name, pluginDirectories);
      if (pluginEntryPath !== undefined) {
        pluginEntries.push(pluginEntryPath);
      }
      continue;
    }

    if (entry.isFile() && entry.name.endsWith(".plugin.js")) {
      pluginEntries.push(path.join(directory, entry.name));
    }
  }

  pluginEntries.sort((left, right) => left.localeCompare(right));
  return pluginEntries;
}

function loadPluginEntry(entryPath: string, workspaceRoot: string): LoadedDesktopCodePlugin {
  const pluginRoot = path.dirname(entryPath);
  const relativePluginRoot = path.relative(workspaceRoot, pluginRoot);

  if (!fs.existsSync(entryPath)) throw new Error("The file plugin.js is missing.");
  const plugin = readPluginFile(entryPath);
  let referenceRepositoryPath = relativePluginRoot;
  if (plugin.referenceRepositoryPath !== undefined) {
    referenceRepositoryPath = plugin.referenceRepositoryPath;
  } else if (relativePluginRoot.startsWith("..")) {
    referenceRepositoryPath = pluginRoot;
  }

  return {
    plugin,
    entryPath,
    pluginRoot,
    referenceRepositoryPath,
  };
}

export function loadDesktopLocalPlugins(
  directories: string[],
  options?: LoadDesktopLocalPluginsOptions,
): LoadedDesktopCodePlugin[] {
  const plugins: LoadedDesktopCodePlugin[] = [];
  const workspaceRoot = resolveWorkspaceRoot();

  for (const directory of directories) {
    for (const entryPath of collectPluginEntryPaths(directory, directories)) {
      try {
        plugins.push(loadPluginEntry(entryPath, workspaceRoot));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        options?.onError?.({ entryPath, message, cause: error });
        console.error(
          `[desktop-plugin-loader] Failed to load code plugin at ${entryPath}: ${message}`,
        );
      }
    }
  }

  return plugins;
}
