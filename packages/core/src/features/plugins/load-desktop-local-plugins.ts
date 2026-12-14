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
  strict?: boolean;
  onError?: (error: DesktopPluginLoadError) => void;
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

function findPluginEntryPath(directory: string, entryName: string): string | undefined {
  const candidateEntryPaths = [
    path.join(directory, entryName, "plugin.js"),
    path.join(directory, entryName, "dist", "plugin.js"),
  ];
  return candidateEntryPaths.find((entryPath) => fs.existsSync(entryPath));
}

function collectPluginEntryPaths(directory: string): string[] {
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
      const pluginEntryPath = findPluginEntryPath(directory, entry.name);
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

function loadPluginEntry(entryPath: string): LoadedDesktopCodePlugin {
  const pluginRoot = path.dirname(entryPath);
  const workspaceRoot = resolveWorkspaceRoot();
  const relativePluginRoot = path.relative(workspaceRoot, pluginRoot);

  Reflect.deleteProperty(localRequire.cache, localRequire.resolve(entryPath));
  const moduleExports = localRequire(entryPath) as unknown;
  const plugin = readPluginExport(moduleExports);
  pluginSdk.assertPluginPersistenceContract(plugin);
  pluginSdk.assertSupportedPluginContractVersion(pluginSdk.toPluginDescriptor(plugin));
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
  const errors: DesktopPluginLoadError[] = [];

  for (const directory of directories) {
    for (const entryPath of collectPluginEntryPaths(directory)) {
      try {
        plugins.push(loadPluginEntry(entryPath));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const loadError = { entryPath, message };
        errors.push(loadError);
        options?.onError?.(loadError);
        console.error(
          `[desktop-plugin-loader] Failed to load code plugin at ${entryPath}: ${message}`,
        );
      }
    }
  }

  if (options?.strict === true && errors.length > 0) {
    const details = errors
      .map((error) => `${error.entryPath}: ${error.message}`)
      .join("; ");
    throw new Error(`Failed to load ${String(errors.length)} local code plugin(s): ${details}`);
  }

  return plugins;
}
