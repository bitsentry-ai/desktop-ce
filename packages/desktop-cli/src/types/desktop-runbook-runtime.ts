declare module '@bitsentry-desktop/runbook-runtime' {
  export const DesktopRunbookRuntime: {
    create: (
      options?: import('../cli/runRunbooksCli').RunbookCliRuntimeOptions,
    ) => Promise<import('../cli/runRunbooksCli').RunbookCliRuntime>
  }
}
