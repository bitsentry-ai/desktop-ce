import type { DesktopPreloadBridgePort } from "../desktop/desktop-preload-bridge";
import type { AgentUsagePreloadApis } from "./agent-usage-bridge";
import { AGENT_USAGE_IPC_CHANNELS } from "./agent-usage-ipc-channels";
import type {
  AgentAccount,
  AgentLimitsReport,
  AgentSignInState,
  AgentUsageAccess,
  AgentUsageSummary,
} from "./agent-usage-schemas";

/**
 * Builds the preload side of the agent usage and account APIs. It only forwards: the main process validates every
 * payload it receives, and the renderer validates each sign-in event. A sandboxed preload cannot load `zod`, so this
 * module imports only types from the schema file.
 */
export function createAgentUsagePreloadBridge(bridge: DesktopPreloadBridgePort): AgentUsagePreloadApis {
  return {
    agentUsage: {
      getAccess: () => bridge.invoke<AgentUsageAccess>(AGENT_USAGE_IPC_CHANNELS.getAccess),
      setAccess: (provider, allowed) =>
        bridge.invoke<AgentUsageAccess>(AGENT_USAGE_IPC_CHANNELS.setAccess, provider, allowed),
      getSummary: (input) =>
        bridge.invoke<AgentUsageSummary>(AGENT_USAGE_IPC_CHANNELS.getSummary, input),
      getLimits: (input) =>
        bridge.invoke<AgentLimitsReport>(AGENT_USAGE_IPC_CHANNELS.getLimits, input),
    },
    agentAccounts: {
      get: (provider) => bridge.invoke<AgentAccount>(AGENT_USAGE_IPC_CHANNELS.getAccount, provider),
      startSignIn: (provider) =>
        bridge.invoke<AgentSignInState>(AGENT_USAGE_IPC_CHANNELS.startSignIn, provider),
      cancelSignIn: (provider, flowId) =>
        bridge.invoke<AgentSignInState>(AGENT_USAGE_IPC_CHANNELS.cancelSignIn, provider, flowId),
      signOut: (provider) => bridge.invoke<AgentAccount>(AGENT_USAGE_IPC_CHANNELS.signOut, provider),
      onSignInState: (callback) => {
        const listener = (_event: unknown, payload: unknown): void => {
          callback(payload);
        };
        bridge.on(AGENT_USAGE_IPC_CHANNELS.signInStateEvent, listener);
        return () => {
          bridge.removeListener(AGENT_USAGE_IPC_CHANNELS.signInStateEvent, listener);
        };
      },
    },
  };
}
