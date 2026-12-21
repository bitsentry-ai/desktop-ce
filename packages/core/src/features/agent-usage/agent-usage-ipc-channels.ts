/** IPC channels for `window.bitsentry.agentUsage` and `window.bitsentry.agentAccounts`. */
export const AGENT_USAGE_IPC_CHANNELS = {
  getAccess: "bitsentry:agentUsage:getAccess",
  setAccess: "bitsentry:agentUsage:setAccess",
  getSummary: "bitsentry:agentUsage:getSummary",
  getLimits: "bitsentry:agentUsage:getLimits",
  getAccount: "bitsentry:agentAccounts:get",
  startSignIn: "bitsentry:agentAccounts:startSignIn",
  cancelSignIn: "bitsentry:agentAccounts:cancelSignIn",
  signOut: "bitsentry:agentAccounts:signOut",
  signInStateEvent: "bitsentry:agentAccounts:signInState",
} as const;
