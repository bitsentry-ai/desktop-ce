/** The step that says best where a run stands: the running one, else the last finished one, else the first. */
export function getLatestStep<T extends { status: string }>(steps: readonly T[]): T | undefined {
  return (
    steps.find((step) => step.status === 'running') ??
    [...steps].reverse().find((step) => step.status === 'failed' || step.status === 'cancelled' || step.status === 'completed') ??
    steps[0]
  )
}
