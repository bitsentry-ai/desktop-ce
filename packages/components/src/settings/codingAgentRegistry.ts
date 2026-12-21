import type { ComponentType } from "react";
import { getCatalogModelIds } from "@bitsentry-ce/core/features/llm/modelCatalog";
import { AntigravityLogo, ClaudeCodeLogo, CodexLogo, OpenCodeLogo } from "../chat/ProviderLogos";
import type { JsonInputObject } from "../json.types";
import type { DesktopLocalLlmSettings } from "../services/desktop-api";
import type { AgentProviderKey } from "@bitsentry-ce/core/features/agent-usage";

export type CodingAgentId = AgentProviderKey;

/** The saved part of one agent's settings, in the shape every agent shares. */
interface CodingAgentSavedSettings {
  enabled: boolean;
  binaryPath: string;
  extraArgs?: string[];
  lastProbe?: unknown;
}

/** Everything the settings screen needs to know about one coding agent CLI. Adding an agent is one entry. */
export interface CodingAgentDefinition {
  id: CodingAgentId;
  displayName: string;
  /** The page the agent's own sign-in opens, named the way the user knows it. */
  signInPageName: string;
  providerSiteUrl: string;
  binaryName: string;
  /** Whether the agent is on before the saved settings load. */
  enabledByDefault: boolean;
  Logo: ComponentType<{ size?: number; className?: string }>;
  defaultModels: string[];
  /** Placeholder for the extra arguments field; absent when the agent takes no extra arguments. */
  extraArgsPlaceholder?: string;
  readSettings: (settings: DesktopLocalLlmSettings) => CodingAgentSavedSettings;
  toSettingsPatch: (settings: CodingAgentSavedSettings) => JsonInputObject;
}

function basePatch(settings: CodingAgentSavedSettings) {
  return { enabled: settings.enabled, binaryPath: settings.binaryPath };
}

/** The coding agents in display order. */
export const CODING_AGENTS: readonly CodingAgentDefinition[] = [
  {
    id: "codex",
    displayName: "Codex",
    signInPageName: "ChatGPT",
    providerSiteUrl: "https://openai.com/codex",
    binaryName: "codex",
    enabledByDefault: true,
    Logo: CodexLogo,
    defaultModels: [],
    extraArgsPlaceholder: "--profile personal",
    readSettings: (settings) => ({ ...settings.codex, extraArgs: settings.codex.codexArgs }),
    toSettingsPatch: (settings) => ({ codex: { ...basePatch(settings), codexArgs: settings.extraArgs } }),
  },
  {
    id: "claude_code",
    displayName: "Claude Code",
    signInPageName: "Claude",
    providerSiteUrl: "https://www.anthropic.com/claude-code",
    binaryName: "claude",
    enabledByDefault: true,
    Logo: ClaudeCodeLogo,
    defaultModels: getCatalogModelIds("claude_code"),
    readSettings: (settings) => settings.claudeCode,
    toSettingsPatch: (settings) => ({ claudeCode: basePatch(settings) }),
  },
  {
    id: "opencode",
    displayName: "OpenCode",
    signInPageName: "OpenCode",
    providerSiteUrl: "https://opencode.ai/docs/cli/",
    binaryName: "opencode",
    enabledByDefault: true,
    Logo: OpenCodeLogo,
    defaultModels: getCatalogModelIds("opencode"),
    extraArgsPlaceholder: "--pure",
    readSettings: (settings) => ({ ...settings.opencode, extraArgs: settings.opencode.opencodeArgs }),
    toSettingsPatch: (settings) => ({ opencode: { ...basePatch(settings), opencodeArgs: settings.extraArgs } }),
  },
  {
    id: "antigravity",
    displayName: "Antigravity",
    signInPageName: "Google",
    providerSiteUrl: "https://antigravity.google",
    binaryName: "agy",
    enabledByDefault: false,
    Logo: AntigravityLogo,
    defaultModels: getCatalogModelIds("antigravity"),
    readSettings: (settings) => settings.antigravity,
    toSettingsPatch: (settings) => ({ antigravity: basePatch(settings) }),
  },
];

/** Looks up one agent's definition. */
export function getCodingAgent(id: CodingAgentId): CodingAgentDefinition {
  const agent = CODING_AGENTS.find((candidate) => candidate.id === id);
  if (agent === undefined) throw new Error(`Unknown coding agent: ${id}`);
  return agent;
}
