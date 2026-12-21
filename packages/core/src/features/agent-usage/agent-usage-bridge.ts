import type {
  AgentAccount,
  AgentLimitsInput,
  AgentLimitsReport,
  AgentProviderKey,
  AgentSignInState,
  AgentUsageAccess,
  AgentUsageSummary,
  AgentUsageSummaryInput,
} from "./agent-usage-schemas";

/** `window.bitsentry.agentUsage`: local usage history, rate limits and the consent that gates both. */
export interface AgentUsageApi {
  getAccess(): Promise<AgentUsageAccess>;
  setAccess(provider: AgentProviderKey, allowed: boolean): Promise<AgentUsageAccess>;
  getSummary(input: AgentUsageSummaryInput): Promise<AgentUsageSummary>;
  getLimits(input: AgentLimitsInput): Promise<AgentLimitsReport>;
}

/**
 * `window.bitsentry.agentAccounts`: who is signed in to each CLI, plus sign in and sign out through the CLI itself.
 * `onSignInState` hands over each event as the preload received it; the caller checks it with `agentSignInStateSchema`.
 */
export interface AgentAccountsApi {
  get(provider: AgentProviderKey): Promise<AgentAccount>;
  startSignIn(provider: AgentProviderKey): Promise<AgentSignInState>;
  cancelSignIn(provider: AgentProviderKey, flowId: string): Promise<AgentSignInState>;
  signOut(provider: AgentProviderKey): Promise<AgentAccount>;
  onSignInState(callback: (state: unknown) => void): () => void;
}

/** The part of `window.bitsentry` the preload adds for agent usage and accounts. */
export interface AgentUsagePreloadApis {
  agentUsage: AgentUsageApi;
  agentAccounts: AgentAccountsApi;
}
