import { useSyncExternalStore } from "react";
import { agentSignInStateSchema } from "@bitsentry-ce/core/features/agent-usage";
import type {
  AgentAccount,
  AgentAccountsApi,
  AgentNotice,
  AgentProviderKey,
  AgentSignInPhase,
  AgentSignInState,
  AgentUsageApi,
} from "@bitsentry-ce/core/features/agent-usage";
import type { useTranslation } from "@bitsentry-ce/i18n";
import { CE_QUERY_KEY_PREFIX } from "../services/ceQueryKeyPrefix";
import { getDesktopApi } from "../services/desktop-api";

/** Query key prefix of everything the Usage page reads; invalidate it when usage access changes. */
export const AGENT_USAGE_QUERY_KEY = [CE_QUERY_KEY_PREFIX, "agent-usage"] as const;

/** Query key of the per-agent usage access switches, shared by Settings and the Usage page. */
export const AGENT_USAGE_ACCESS_QUERY_KEY = [CE_QUERY_KEY_PREFIX, "coding-agent-usage-access"] as const;

type TranslationFunction = ReturnType<typeof useTranslation>["t"];

function isAgentAccountsApi(value: unknown): value is AgentAccountsApi {
  return (
    typeof value === "object" &&
    value !== null &&
    "get" in value &&
    typeof value.get === "function" &&
    "startSignIn" in value &&
    typeof value.startSignIn === "function" &&
    "cancelSignIn" in value &&
    typeof value.cancelSignIn === "function" &&
    "signOut" in value &&
    typeof value.signOut === "function" &&
    "onSignInState" in value &&
    typeof value.onSignInState === "function"
  );
}

function isAgentUsageApi(value: unknown): value is AgentUsageApi {
  return (
    typeof value === "object" &&
    value !== null &&
    "getAccess" in value &&
    typeof value.getAccess === "function" &&
    "setAccess" in value &&
    typeof value.setAccess === "function"
  );
}

/** The account bridge, or null when this main process or build has none. */
export function getAgentAccountsApi(): AgentAccountsApi | null {
  const api: unknown = getDesktopApi();
  if (typeof api !== "object" || api === null || !("agentAccounts" in api)) return null;
  return isAgentAccountsApi(api.agentAccounts) ? api.agentAccounts : null;
}

/** The usage bridge, or null when this main process or build has none. */
export function getAgentUsageApi(): AgentUsageApi | null {
  const api: unknown = getDesktopApi();
  if (typeof api !== "object" || api === null || !("agentUsage" in api)) return null;
  return isAgentUsageApi(api.agentUsage) ? api.agentUsage : null;
}

/** Sign-in flows by provider, as the main process last reported them. */
export type AgentSignInStates = Readonly<Partial<Record<AgentProviderKey, AgentSignInState>>>;

let signInSnapshot: AgentSignInStates = {};
const signInListeners = new Set<() => void>();
const finishedSignInFlowIds = new Set<string>();

const FINISHED_SIGN_IN_RANK = 3;
const SIGN_IN_PHASE_RANK: Readonly<Record<AgentSignInPhase, number>> = {
  starting: 0,
  waiting: 1,
  verifying: 2,
  succeeded: FINISHED_SIGN_IN_RANK,
  failed: FINISHED_SIGN_IN_RANK,
  cancelled: FINISHED_SIGN_IN_RANK,
};

function isStaleSignInState(state: AgentSignInState): boolean {
  if (state.flowId === "") return false;
  if (finishedSignInFlowIds.has(state.flowId)) return true;
  const current = signInSnapshot[state.provider];
  if (current?.flowId !== state.flowId) return false;
  return SIGN_IN_PHASE_RANK[state.phase] < SIGN_IN_PHASE_RANK[current.phase];
}

/**
 * Records the latest state of one provider's sign-in flow and tells every subscriber.
 * Returns false, and changes nothing, for a state older than the one already recorded for the
 * same flow, or for any state of a flow that already finished, so a late reply never reopens it.
 */
export function publishAgentSignInState(state: AgentSignInState): boolean {
  if (isStaleSignInState(state)) return false;
  if (state.flowId !== "" && SIGN_IN_PHASE_RANK[state.phase] === FINISHED_SIGN_IN_RANK) {
    finishedSignInFlowIds.add(state.flowId);
  }
  signInSnapshot = { ...signInSnapshot, [state.provider]: state };
  for (const listener of signInListeners) listener();
  return true;
}

/** Forgets one provider's sign-in flow, for example once it has finished. */
export function clearAgentSignInState(provider: AgentProviderKey): void {
  if (signInSnapshot[provider] === undefined) return;
  signInSnapshot = { ...signInSnapshot, [provider]: undefined };
  for (const listener of signInListeners) listener();
}

function getSignInSnapshot(): AgentSignInStates {
  return signInSnapshot;
}

/** The latest sign-in flow of each provider, kept current through `subscribeToBridge`. */
export function useAgentSignInStates(
  subscribeToBridge: (listener: () => void) => () => void,
): AgentSignInStates {
  return useSyncExternalStore(subscribeToBridge, getSignInSnapshot, getSignInSnapshot);
}

/** Builds a subscribe function for {@link useAgentSignInStates} that also hands each new, accepted state to `onState`. */
export function createAgentSignInSubscription(
  onState: (state: AgentSignInState) => void,
): (listener: () => void) => () => void {
  return (listener) => {
    signInListeners.add(listener);
    const unsubscribeBridge = getAgentAccountsApi()?.onSignInState((payload) => {
      const state = agentSignInStateSchema.safeParse(payload);
      if (state.success && publishAgentSignInState(state.data)) onState(state.data);
    });
    return () => {
      signInListeners.delete(listener);
      unsubscribeBridge?.();
    };
  };
}

/** Whether a sign-in flow is still running and waiting on the user or the CLI. */
export function isAgentSignInRunning(state: AgentSignInState | undefined): boolean {
  return state !== undefined && (state.phase === "starting" || state.phase === "waiting" || state.phase === "verifying");
}

/** Hides most of an email address: `jane@example.com` becomes `j•••@example.com`. */
export function maskEmail(email: string): string {
  const at = email.indexOf("@");
  if (at <= 0) return `${email.slice(0, 1)}•••`;
  return `${email.slice(0, 1)}•••${email.slice(at)}`;
}

/** The plain-language text for a notice the main process sent. */
export function agentNoticeText(t: TranslationFunction, notice: AgentNotice | undefined): string | null {
  if (notice === undefined) return null;
  switch (notice.code) {
    case "account_status_unknown":
      return t("settings.codingAgents.notice.accountStatusUnknown");
    case "account_providers_connected":
      return t("settings.codingAgents.notice.providersConnected", { count: notice.count ?? 0 });
    case "account_sign_in_needs_terminal":
      return t("settings.codingAgents.notice.signInNeedsTerminal");
    case "sign_in_not_supported":
      return t("settings.codingAgents.notice.signInNotSupported");
    case "sign_in_cli_missing":
      return t("settings.codingAgents.notice.signInCliMissing");
    case "sign_in_timed_out":
      return t("settings.codingAgents.notice.signInTimedOut");
    case "sign_in_unexpected_url":
      return t("settings.codingAgents.notice.signInUnexpectedUrl");
    case "sign_out_failed":
      return t("settings.codingAgents.notice.signOutFailed");
    case "sign_in_failed":
      return t("settings.codingAgents.notice.signInFailed");
    default:
      return null;
  }
}

/** How many upstream providers OpenCode reports, when it reports a count. */
export function connectedProviderCount(account: AgentAccount | undefined): number | null {
  if (account?.notice?.code !== "account_providers_connected") return null;
  return account.notice.count ?? 0;
}
