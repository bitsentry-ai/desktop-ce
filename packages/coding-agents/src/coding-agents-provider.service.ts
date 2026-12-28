import type { JsonObject } from "./json.types.js";
import { setTimeout as delay } from "node:timers/promises";
import { closePooledProcesses, createCodingAgentsProcessEnv, getAgentProcessRuntime, redactError, redactStderrSecrets } from "@bitsentry-ce/agent-providers/process";
import { BinaryProbeCache, createCommandInvocation, resolveOpenCodeWindowsBinary } from "@bitsentry-ce/agent-providers/probe";
import { asRecord, type ProviderDebugRecorder } from "@bitsentry-ce/agent-providers";
import { CodexAppServerClient, listCodexModels as fetchCodexModels } from "@bitsentry-ce/agent-providers/codex";
import { getCatalogModelIds } from "@bitsentry-ce/core/features/llm/modelCatalog";
import type { HostToolContext } from "@bitsentry-ce/core/features/agent-runtime";
import { codingAgentsLogger as log } from "./logger.js";
import { withoutProviderReply } from "./without-provider-reply.js";
import type {
  LocalAiProviderKey,
  LocalAiSettings,
  LocalAiStreamDelta,
  LocalAiExecutionResult,
  CLIProbeResult,
} from "./types.js";
import { DEFAULT_LOCAL_AI_SETTINGS } from "./types.js";
import {
  probeClaudeCode,
  probeCodex,
  probeOpenCode,
  probeAntigravity,
  type detectBinary,
  doctor,
  parseOpenCodeModelIds,
  resolveAndProbeProvider,
  resolveProviderBinaryWithVersion,
  type DoctorResult,
  type ResolvedProviderBinary,
} from "./cli-probe.service.js";
import {
  executeClaudeCode,
  type ClaudeCodeExecutionOptions,
} from "./claude-code-provider.service.js";
import {
  executeCodex,
  type CodexExecutionOptions,
} from "./codex-provider.service.js";
import type { OpenCodeExecutionOptions } from "./opencode-provider.service.js";
import {
  executeAntigravity,
  type AntigravityExecutionOptions,
} from "./antigravity-provider.service.js";
import {
  HostMcpServerService,
  type HostMcpEndpoint,
} from "./host-mcp-server.service.js";

const SETTINGS_KEY = "local_ai_settings";
const CLAUDE_CODE_CATALOG_MODELS = getCatalogModelIds("claude_code");
const OPEN_CODE_MODELS_LOCK_RETRY_DELAYS_MS = [150, 350];
const MODEL_LIST_CACHE_TTL_MS = 5 * 60_000;

export function prependHostSystemInstructions(
  prompt: string,
  systemPrompt: string | undefined,
): string {
  const instructions = systemPrompt?.trim();
  if (instructions === undefined || instructions === "") return prompt;

  // Antigravity ACP, Codex app-server, and OpenCode do not expose a supported
  // system-message field. The prompt already owns the conversation boundary.
  return [instructions, prompt].join("\n\n");
}

export interface CodingAgentsSettingsStore {
  setting: {
    findUnique(args: {
      where: { key: string };
    }): Promise<{ value?: unknown } | null>;
    upsert(args: {
      where: { key: string };
      create: { key: string; value: string };
      update: { value: string };
    }): Promise<{ value?: unknown }>;
  };
}

export type { ProviderDebugRecorder as CodingAgentsDebugRecorder } from "@bitsentry-ce/agent-providers";

export interface CodingAgentsErrorContext {
  provider: string;
  operation: string;
  binaryPath?: string | null;
  preferredBinaryPath?: string | null;
  resolvedPath?: string | null;
  status?: string;
  installed?: boolean;
  authStatus?: string;
  errorKind?: string;
}

export interface CodingAgentsProviderDependencies {
  executeOpenCode(
    options: OpenCodeExecutionOptions,
  ): Promise<LocalAiExecutionResult>;
  reportError(error: unknown, context: CodingAgentsErrorContext): void;
  debugRecorder?: ProviderDebugRecorder;
  executeClaudeCode?: (
    options: ClaudeCodeExecutionOptions,
  ) => Promise<LocalAiExecutionResult>;
  executeCodex?: (
    options: CodexExecutionOptions,
  ) => Promise<LocalAiExecutionResult>;
  executeAntigravity?: (
    options: AntigravityExecutionOptions,
  ) => Promise<LocalAiExecutionResult>;
  probeClaudeCode?: typeof probeClaudeCode;
  probeCodex?: typeof probeCodex;
  probeOpenCode?: typeof probeOpenCode;
  probeAntigravity?: typeof probeAntigravity;
  detectBinary?: typeof detectBinary;
  doctor?: typeof doctor;
}

type ProviderSettingsKey = keyof LocalAiSettings;
type ProviderProbe = (binaryPath: string, args: string[] | undefined) => Promise<CLIProbeResult>;
type ProviderConfig = {
  provider: LocalAiProviderKey;
  settingsKey: ProviderSettingsKey;
  argsKey?: "codexArgs" | "opencodeArgs";
  probeOverride(dependencies: CodingAgentsProviderDependencies): ProviderProbe | undefined;
};

const PROVIDER_CONFIGS: readonly ProviderConfig[] = [
  {
    provider: "claude_code",
    settingsKey: "claudeCode",
    probeOverride: ({ probeClaudeCode: probe }) =>
      probe === undefined ? undefined : (binaryPath) => probe(binaryPath),
  },
  {
    provider: "codex",
    settingsKey: "codex",
    argsKey: "codexArgs",
    probeOverride: ({ probeCodex: probe }) =>
      probe === undefined ? undefined : (binaryPath, args) => probe(binaryPath, args),
  },
  {
    provider: "opencode",
    settingsKey: "opencode",
    argsKey: "opencodeArgs",
    probeOverride: ({ probeOpenCode: probe }) =>
      probe === undefined ? undefined : (binaryPath, args) => probe(binaryPath, args),
  },
  {
    provider: "antigravity",
    settingsKey: "antigravity",
    probeOverride: ({ probeAntigravity: probe }) =>
      probe === undefined ? undefined : (binaryPath) => probe(binaryPath),
  },
];

// Maps composer effort to both Claude Code's native SDK effort and a turn safety cap.
const EFFORT_MAX_TURNS = new Map<string, number>([
  ["low", 3],
  ["medium", 8],
  ["high", 16],
  ["xhigh", 24],
  ["max", 40],
  ["ultrathink", 64],
]);

function effortToMaxTurns(effort: string | undefined): number | undefined {
  if (effort === undefined || effort === "") return undefined;
  return EFFORT_MAX_TURNS.get(effort);
}

function readTraitString(
  value: string | boolean | undefined,
): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim();
  return normalized.length > 0 ? normalized : undefined;
}

function createDefaultLocalAiSettings(): LocalAiSettings {
  return structuredClone(DEFAULT_LOCAL_AI_SETTINGS);
}

function getProviderConfig(provider: LocalAiProviderKey): ProviderConfig {
  return PROVIDER_CONFIGS.find((config) => config.provider === provider) ?? PROVIDER_CONFIGS[0];
}

function getProviderSettings(
  settings: LocalAiSettings,
  provider: LocalAiProviderKey,
) {
  return settings[getProviderConfig(provider).settingsKey];
}

function getProviderArgs(
  settings: LocalAiSettings,
  provider: LocalAiProviderKey,
): string[] | undefined {
  let raw: unknown
  if (provider === "codex") raw = settings.codex.codexArgs
  else if (provider === "opencode") raw = settings.opencode.opencodeArgs
  return Array.isArray(raw) ? (raw as string[]) : undefined
}

function runOpenCodeModelsCommand(
  binaryPath: string,
  args: string[],
  version: string | null,
): Promise<{ stdout: string; stderr: string }> {
  const commandArgs = [...args, "models"];
  if (Number.parseInt(version ?? "", 10) >= 2) commandArgs.push("--standalone");
  return new Promise((resolve, reject) => {
    const invocation = createCommandInvocation(resolveOpenCodeWindowsBinary(binaryPath), commandArgs);
    getAgentProcessRuntime().execFile(
      invocation.command,
      invocation.args,
      { timeout: 10_000, env: createCodingAgentsProcessEnv(process.env) },
      (error, stdout, stderr) => {
        if (error !== null) {
          let message = error instanceof Error ? error.message : "OpenCode models command failed";
          const trimmedStderr = stderr.trim();
          if (trimmedStderr.length > 0 && !message.includes(trimmedStderr)) {
            message = `${message}\n${trimmedStderr}`;
          }
          reject(new Error(redactStderrSecrets(message)));
          return;
        }
        resolve({ stdout, stderr });
      },
    );
  });
}

function probeResultsEqual(
  a: CLIProbeResult | undefined,
  b: CLIProbeResult | undefined,
): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

export class CodingAgentsProviderService {
  private settings: LocalAiSettings = createDefaultLocalAiSettings();
  /** True after a failed read: `settings` holds the defaults then, and saving them would replace the stored ones. */
  private storedSettingsUnread = false;
  private probeCache = new Map<LocalAiProviderKey, CLIProbeResult>();
  private readonly binaryProbeCache = new BinaryProbeCache();
  private readonly hostMcpServer = new HostMcpServerService();
  private readonly modelListCache = new Map<
    string,
    { models: string[]; cachedAtMs: number }
  >();
  private readonly modelListInFlight = new Map<string, Promise<string[]>>();

  constructor(
    private readonly db: CodingAgentsSettingsStore,
    private readonly dependencies: CodingAgentsProviderDependencies,
  ) {}

  async loadSettings(): Promise<LocalAiSettings> {
    try {
      await this.readStoredSettings();
    } catch (err) {
      log.warn("[local-ai] Failed to load settings:", err);
    }
    return this.settings;
  }

  private async readStoredSettings(): Promise<void> {
    this.storedSettingsUnread = true;
    const row = await this.db.setting.findUnique({
      where: { key: SETTINGS_KEY },
    });
    this.storedSettingsUnread = false;
    try {
      if (row !== null && typeof row.value === "string") {
        const parsed: unknown = JSON.parse(row.value);
        const parsedRecord = asRecord(parsed);
        const defaults = createDefaultLocalAiSettings();
        this.settings = {
          claudeCode: {
            ...defaults.claudeCode,
            ...asRecord(parsedRecord?.claudeCode),
          },
          codex: { ...defaults.codex, ...asRecord(parsedRecord?.codex) },
          opencode: {
            ...defaults.opencode,
            ...asRecord(parsedRecord?.opencode),
          },
          antigravity: {
            ...defaults.antigravity,
            ...asRecord(parsedRecord?.antigravity),
          },
        };
      }
    } catch (err) {
      log.warn("[local-ai] Stored settings are damaged, using the defaults:", err);
    }
  }

  private invalidateModelListCache(provider?: LocalAiProviderKey): void {
    if (provider === undefined) {
      this.modelListCache.clear();
      return;
    }
    const prefix = `${provider}\u0000`;
    for (const key of this.modelListCache.keys()) {
      if (key.startsWith(prefix)) {
        this.modelListCache.delete(key);
      }
    }
  }

  async saveSettings(
    patch: Partial<LocalAiSettings>,
  ): Promise<LocalAiSettings> {
    if (this.storedSettingsUnread) {
      // The patch comes from a screen that showed the defaults, so it would replace saved values that nobody saw.
      throw new Error("The saved coding agent settings could not be read. Open the settings again before you change them.");
    }
    const prev = this.settings;
    this.settings = this.mergeSettingsPatch(patch);
    this.clearStaleProbeStates(patch, prev);
    try {
      await this.persistSettings();
    } catch (err) {
      this.settings = prev;
      throw err;
    }
    return this.settings;
  }

  getSettings(): LocalAiSettings {
    return this.settings;
  }

  /** The settings for a screen that can save them back, so it never gets the defaults of a failed read. */
  async getEditableSettings(): Promise<LocalAiSettings> {
    if (this.storedSettingsUnread) await this.readStoredSettings();
    return this.settings;
  }

  private mergeSettingsPatch(patch: Partial<LocalAiSettings>): LocalAiSettings {
    return {
      ...this.settings,
      ...patch,
      claudeCode: { ...this.settings.claudeCode, ...patch.claudeCode },
      codex: { ...this.settings.codex, ...patch.codex },
      opencode: { ...this.settings.opencode, ...patch.opencode },
      antigravity: { ...this.settings.antigravity, ...patch.antigravity },
    };
  }

  private clearStaleProbeStates(
    patch: Partial<LocalAiSettings>,
    previous: LocalAiSettings,
  ): void {
    for (const config of PROVIDER_CONFIGS) {
      const patchSettings = patch[config.settingsKey] as JsonObject | undefined;
      if (patchSettings === undefined) continue;
      const previousSettings = getProviderSettings(previous, config.provider);
      const binaryChanged =
        patchSettings.binaryPath !== undefined &&
        patchSettings.binaryPath !== previousSettings.binaryPath;
      const argsChanged =
        config.argsKey !== undefined &&
        patchSettings[config.argsKey] !== undefined &&
        JSON.stringify(patchSettings[config.argsKey]) !==
          JSON.stringify(getProviderArgs(previous, config.provider));
      if (!binaryChanged && !argsChanged) continue;

      delete this.settings[config.settingsKey].lastProbe;
      this.probeCache.delete(config.provider);
      this.binaryProbeCache.invalidateProvider(config.provider);
      this.invalidateModelListCache(config.provider);
    }
  }

  async probe(provider: LocalAiProviderKey): Promise<CLIProbeResult> {
    const settings = getProviderSettings(this.settings, provider);
    const args = getProviderArgs(this.settings, provider);
    this.invalidateModelListCache(provider);
    const { entry } = await this.binaryProbeCache.getOrProbe({
      provider,
      configuredBinaryPath: settings.binaryPath,
      extraArgs: args,
      forceRefresh: true,
      compute: async () => {
        const { resolvedPath, probe } = await this.detectAndProbe(provider, settings.binaryPath);
        const result = { resolvedBinaryPath: resolvedPath ?? settings.binaryPath, probe };
        // The path changed during the check, so the answer says nothing about the saved one.
        if (getProviderSettings(this.settings, provider).binaryPath !== settings.binaryPath) return result;
        await this.updateProbeState(provider, probe, true);
        if (probe.status === "error") {
          this.dependencies.reportError(
            new Error(probe.message ?? `Local AI probe failed for ${provider}`),
            {
              provider,
              operation: "probe",
              binaryPath: settings.binaryPath,
              status: probe.status,
              installed: probe.installed,
              authStatus: probe.auth.status,
              errorKind: probe.errorKind,
            },
          );
        }
        return result;
      },
    });
    return entry.probe;
  }

  async getCachedResolvedBinary(provider: LocalAiProviderKey): Promise<string | null> {
    const settings = getProviderSettings(this.settings, provider);
    const entry = this.binaryProbeCache.getCached(
      provider,
      settings.binaryPath,
      getProviderArgs(this.settings, provider),
    );
    if (entry === undefined || !entry.probe.installed || entry.probe.status === "error" || entry.resolvedBinaryPath === null) {
      return null;
    }
    return (await this.binaryProbeCache.isFresh(entry)) ? entry.resolvedBinaryPath : null;
  }

  /** Finds the CLI. With a preferred path, answers null when that path does not work. */
  async detect(
    provider: LocalAiProviderKey,
    preferredBinaryPath?: string,
  ): Promise<string | null> {
    const resolved = await this.resolveBinary(provider, preferredBinaryPath, false);
    if (resolved === null) this.reportDetectionFailure(provider, preferredBinaryPath);
    return resolved?.resolvedPath ?? null;
  }

  private async resolveBinary(
    provider: LocalAiProviderKey,
    binaryPath: string | undefined,
    allowFallback = true,
  ): Promise<ResolvedProviderBinary | null> {
    const detect = this.dependencies.detectBinary;
    if (detect === undefined) return resolveProviderBinaryWithVersion(provider, binaryPath, allowFallback);
    const resolvedPath = await detect(provider, binaryPath);
    return resolvedPath === null ? null : { resolvedPath, version: this.probeCache.get(provider)?.version ?? null };
  }

  private reportDetectionFailure(
    provider: LocalAiProviderKey,
    preferredBinaryPath: string | undefined,
  ): void {
    this.dependencies.reportError(
      new Error(`Local AI binary detection failed for ${provider}`),
      {
        provider,
        operation: "detect",
        preferredBinaryPath: preferredBinaryPath ?? null,
      },
    );
  }

  private async detectAndProbe(
    provider: LocalAiProviderKey,
    binaryPath: string,
  ): Promise<{ resolvedPath: string | null; probe: CLIProbeResult }> {
    const args = getProviderArgs(this.settings, provider);
    const override = getProviderConfig(provider).probeOverride(this.dependencies);
    if (this.dependencies.detectBinary === undefined && override === undefined) {
      return resolveAndProbeProvider(provider, binaryPath, args);
    }
    const resolvedPath = (await this.resolveBinary(provider, binaryPath))?.resolvedPath ?? null;
    const executionBinaryPath = resolvedPath ?? binaryPath;
    if (override !== undefined) {
      return { resolvedPath, probe: await override(executionBinaryPath, args) };
    }
    const { probe } = await resolveAndProbeProvider(provider, executionBinaryPath, args);
    return { resolvedPath, probe };
  }

  async runDoctor(provider: LocalAiProviderKey): Promise<DoctorResult> {
    const settings = getProviderSettings(this.settings, provider);
    const args = getProviderArgs(this.settings, provider);
    this.binaryProbeCache.invalidateProvider(provider);
    this.invalidateModelListCache(provider);
    const result = await (this.dependencies.doctor ?? doctor)(
      provider,
      settings.binaryPath,
      args,
    );
    if (result.probe.status === "error") {
      this.dependencies.reportError(
        new Error(
          result.probe.message ?? `Local AI doctor failed for ${provider}`,
        ),
        {
          provider,
          operation: "doctor",
          binaryPath: settings.binaryPath,
          resolvedPath: result.resolvedPath ?? null,
          errorKind: result.probe.errorKind,
        },
      );
    }
    return result;
  }

  isReady(provider: LocalAiProviderKey): boolean {
    const settings = getProviderSettings(this.settings, provider);
    if (!settings.enabled) return false;

    const probe = this.probeCache.get(provider) ?? settings.lastProbe;
    return probe?.status === "ready" || probe?.status === "warning";
  }

  private async persistSettings(): Promise<void> {
    await this.db.setting.upsert({
      where: { key: SETTINGS_KEY },
      create: { key: SETTINGS_KEY, value: JSON.stringify(this.settings) },
      update: { value: JSON.stringify(this.settings) },
    });
  }

  private async updateProbeState(
    provider: LocalAiProviderKey,
    result: CLIProbeResult,
    forcePersist = false,
  ): Promise<void> {
    const settingsKey = getProviderConfig(provider).settingsKey;
    const previousProbe = this.settings[settingsKey].lastProbe;
    const changed = !probeResultsEqual(previousProbe, result);

    this.probeCache.set(provider, result);
    this.settings[settingsKey].lastProbe = result;

    if (forcePersist || changed) {
      if (this.storedSettingsUnread) return;
      await this.persistSettings().catch((err: unknown) => {
        log.warn("[local-ai] Failed to persist probe state:", err);
      });
    }
  }

  private async prepareProviderForExecution(
    provider: LocalAiProviderKey,
  ): Promise<{ binaryPath: string; probe: CLIProbeResult }> {
    const settings = getProviderSettings(this.settings, provider);
    const args = getProviderArgs(this.settings, provider);
    const { entry, fromCache } = await this.binaryProbeCache.getOrProbe({
      provider,
      configuredBinaryPath: settings.binaryPath,
      extraArgs: args,
      // Always re-probe after an error so login recovery takes effect immediately.
      retryOnError: true,
      compute: async () => {
        const { resolvedPath, probe } = await this.detectAndProbe(provider, settings.binaryPath);
        if (resolvedPath === null) this.reportDetectionFailure(provider, settings.binaryPath);
        return { resolvedBinaryPath: resolvedPath ?? settings.binaryPath, probe };
      },
    });

    if (!fromCache) {
      await this.updateProbeState(provider, entry.probe);
    }

    if (entry.probe.status === "error") {
      throw new Error(
        entry.probe.message ??
          `Local AI provider "${provider}" failed its startup probe.`,
      );
    }

    return {
      binaryPath: entry.resolvedBinaryPath ?? settings.binaryPath,
      probe: entry.probe,
    };
  }

  async execute(
    provider: LocalAiProviderKey,
    prompt: string,
    abortController: AbortController,
    onDelta?: (delta: LocalAiStreamDelta) => void,
    cwd?: string,
    model?: string,
    accessLevel?: "auto-accept-edits" | "full-access",
    traitValues?: Record<string, string | boolean>,
    hostToolContext?: HostToolContext,
    systemPrompt?: string,
  ): Promise<LocalAiExecutionResult> {
    const settings = getProviderSettings(this.settings, provider);
    if (!settings.enabled) {
      throw new Error(
        `Local AI provider "${provider}" is disabled. Enable it in Settings.`,
      );
    }
    const { binaryPath, probe } =
      await this.prepareProviderForExecution(provider);
    const mcpEndpoint = await this.createHostMcpEndpoint(
      provider,
      probe,
      hostToolContext,
    );
    const promptWithHostInstructions = prependHostSystemInstructions(
      prompt,
      systemPrompt,
    );

    try {
      if (provider === "claude_code") {
        const effort = readTraitString(traitValues?.effort);
        return await (this.dependencies.executeClaudeCode ?? executeClaudeCode)({
          prompt,
          binaryPath,
          abortController,
          cwd,
          model,
          accessLevel,
          effort,
          maxTurns: effortToMaxTurns(effort),
          contextWindow: readTraitString(traitValues?.contextWindow),
          hostToolContext,
          systemPrompt,
          onDelta,
          debug: this.dependencies.debugRecorder,
        });
      }

      if (provider === "opencode") {
        return await this.dependencies.executeOpenCode({
          prompt: promptWithHostInstructions,
          binaryPath,
          abortController,
          cwd,
          model,
          accessLevel,
          traitValues,
          opencodeArgs: this.settings.opencode.opencodeArgs,
          mcpEndpoint,
          onDelta,
        });
      }

      if (provider === "antigravity") {
        return await (this.dependencies.executeAntigravity ?? executeAntigravity)({
          prompt: promptWithHostInstructions,
          binaryPath,
          abortController,
          cwd,
          model,
          accessLevel,
          traitValues,
          mcpEndpoint,
          onDelta,
        });
      }

      return await (this.dependencies.executeCodex ?? executeCodex)({
        prompt,
        binaryPath,
        abortController,
        cwd,
        model,
        accessLevel,
        traitValues,
        codexArgs: this.settings.codex.codexArgs,
        mcpEndpoint,
        systemPrompt,
        onDelta,
        debug: this.dependencies.debugRecorder,
      });
    } catch (error) {
      // The person and the run history see this text, and a CLI can repeat a key that was refused.
      redactError(error);
      throw withoutProviderReply(error, provider);
    } finally {
      if (mcpEndpoint !== undefined) {
        this.hostMcpServer.closeSession(mcpEndpoint.token);
      }
    }
  }

  private async createHostMcpEndpoint(
    provider: LocalAiProviderKey,
    probe: CLIProbeResult,
    context: HostToolContext | undefined,
  ): Promise<HostMcpEndpoint | undefined> {
    if (provider === "claude_code" || context === undefined) return undefined;
    if (probe.status !== "ready" || probe.version === null) {
      throw new Error(
        `Local AI provider "${provider}" must support MCP host tools. Update the CLI and run its doctor check again.`,
      );
    }
    return this.hostMcpServer.createSession(context);
  }

  async listModels(provider: LocalAiProviderKey): Promise<string[]> {
    if (provider === "claude_code") {
      return [...CLAUDE_CODE_CATALOG_MODELS];
    }
    if (provider === "opencode") {
      return this.getCachedOrLoadModels(provider, () => this.loadOpenCodeModels());
    }
    if (provider === "antigravity") {
      return getCatalogModelIds("antigravity");
    }
    return this.getCachedOrLoadModels(provider, () => this.loadCodexModels());
  }

  private async getCachedOrLoadModels(
    provider: LocalAiProviderKey,
    loader: () => Promise<string[]>,
  ): Promise<string[]> {
    const { binaryPath } = getProviderSettings(this.settings, provider);
    const args = getProviderArgs(this.settings, provider) ?? [];
    const cacheKey = `${provider}\u0000${binaryPath}\u0000${JSON.stringify(args)}`;
    const cached = this.modelListCache.get(cacheKey);
    if (
      cached !== undefined &&
      Date.now() - cached.cachedAtMs < MODEL_LIST_CACHE_TTL_MS
    ) {
      return [...cached.models];
    }

    const active = this.modelListInFlight.get(cacheKey);
    if (active !== undefined) {
      return active;
    }

    const promise = loader()
      .then((models) => {
        if (models.length > 0) {
          this.modelListCache.set(cacheKey, {
            models: [...models],
            cachedAtMs: Date.now(),
          });
        }
        return models;
      })
      .finally(() => {
        if (this.modelListInFlight.get(cacheKey) === promise) {
          this.modelListInFlight.delete(cacheKey);
        }
      });
    this.modelListInFlight.set(cacheKey, promise);
    return promise;
  }

  private async resolveBinaryForModelList(
    provider: "opencode" | "codex",
  ): Promise<{ resolvedPath: string; version: string | null }> {
    const { binaryPath, lastProbe } = getProviderSettings(this.settings, provider);
    const resolvedPath = await this.getCachedResolvedBinary(provider);
    if (resolvedPath !== null) return { resolvedPath, version: lastProbe?.version ?? null };
    return (await this.resolveBinary(provider, binaryPath)) ?? { resolvedPath: binaryPath, version: null };
  }

  private async loadOpenCodeModels(): Promise<string[]> {
    try {
      const { resolvedPath, version } = await this.resolveBinaryForModelList("opencode");
      const result = await this.runOpenCodeModelsCommandWithLockRetry(
        resolvedPath,
        version,
        this.settings.opencode.opencodeArgs,
      );
      return parseOpenCodeModelIds(result.stdout, result.stderr);
    } catch (err) {
      log.warn("[local-ai] Failed to list OpenCode models:", err);
      this.dependencies.reportError(err, {
        provider: "opencode",
        operation: "listModels",
        binaryPath: this.settings.opencode.binaryPath,
      });
      throw err;
    }
  }

  private async runOpenCodeModelsCommandWithLockRetry(
    binaryPath: string,
    version: string | null,
    args: string[] = [],
  ): Promise<{ stdout: string; stderr: string }> {
    let lastError: unknown;
    for (const delayMs of [0, ...OPEN_CODE_MODELS_LOCK_RETRY_DELAYS_MS]) {
      if (delayMs > 0) await delay(delayMs);

      try {
        return await runOpenCodeModelsCommand(binaryPath, args, version);
      } catch (err) {
        lastError = err;
        if (!(err instanceof Error && /\bdatabase is locked\b/i.test(err.message))) throw err;
      }
    }

    throw lastError;
  }

  private async loadCodexModels(): Promise<string[]> {
    let client: CodexAppServerClient | undefined;
    try {
      const os = await import("os");
      const { resolvedPath } = await this.resolveBinaryForModelList("codex");
      client = new CodexAppServerClient(
        resolvedPath,
        os.tmpdir(),
        this.settings.codex.codexArgs,
      );
      await client.start();
      const models = await fetchCodexModels(client);
      if (models.length > 0) {
        return models.map((model) => model.id);
      }
      const fallback = asRecord(await client.sendRequest("model/list", {}));
      const legacyModels = Array.isArray(fallback?.models) ? fallback.models : [];
      return legacyModels
        .map((entry) => readModelId(asRecord(entry)))
        .filter((id): id is string => id !== null);
    } catch (err) {
      redactError(err);
      log.warn("[local-ai] Failed to list Codex models:", err);
      this.dependencies.reportError(err, {
        provider: "codex",
        operation: "listModels",
        binaryPath: this.settings.codex.binaryPath,
      });
      throw err;
    } finally {
      await client?.kill();
    }
  }

  async destroy(): Promise<void> {
    this.probeCache.clear();
    this.binaryProbeCache.clear();
    this.modelListCache.clear();
    this.modelListInFlight.clear();
    await closePooledProcesses();
    await this.hostMcpServer.stop();
  }
}

function readModelId(model: JsonObject | undefined): string | null {
  if (model === undefined) return null;
  if (typeof model.model === "string") return model.model;
  if (typeof model.slug === "string") return model.slug;
  if (typeof model.id === "string") return model.id;
  return null;
}
