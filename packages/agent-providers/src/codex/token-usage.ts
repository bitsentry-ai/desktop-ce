import { asFiniteNumber, asRecord, type ProviderTokenUsage } from '../types.js'

export interface CodexUsageBreakdown {
  inputTokens?: number
  outputTokens?: number
  cachedInputTokens?: number
  reasoningTokens?: number
  totalTokens?: number
}

function firstNumber(...values: unknown[]): number | undefined {
  for (const value of values) {
    const num = asFiniteNumber(value)
    if (num !== undefined) return num
  }
  return undefined
}

function parseCodexUsageBreakdown(raw: unknown): CodexUsageBreakdown | undefined {
  const record = asRecord(raw)
  if (record === undefined) return undefined
  const inputTokens = firstNumber(record.inputTokens, record.input_tokens)
  const outputTokens = firstNumber(record.outputTokens, record.output_tokens)
  const cachedInputTokens = firstNumber(record.cachedInputTokens, record.cached_input_tokens)
  const reasoningTokens = firstNumber(record.reasoningOutputTokens, record.reasoning_output_tokens)
  const totalTokens = firstNumber(record.totalTokens, record.total_tokens)

  if (
    inputTokens === undefined &&
    outputTokens === undefined &&
    cachedInputTokens === undefined &&
    reasoningTokens === undefined &&
    totalTokens === undefined
  ) {
    return undefined
  }
  return { inputTokens, outputTokens, cachedInputTokens, reasoningTokens, totalTokens }
}

function deltaOrValue(current: number | undefined, baseline: number | undefined): number | undefined {
  if (current === undefined) return undefined
  if (baseline === undefined) return current
  const diff = current - baseline
  return diff >= 0 ? diff : current
}

function inferBaselineComponent(
  totalValue: number | undefined,
  lastValue: number | undefined,
): number | undefined {
  if (totalValue === undefined || lastValue === undefined) return undefined
  return totalValue >= lastValue ? totalValue - lastValue : 0
}

/**
 * Tracks per-turn token usage for Codex `thread/tokenUsage/updated` notifications
 * using the delta of cumulative `total` snapshots with `last` as fallback
 * (matches T3 Code `CodexTurnTokenUsage` so multi-step tool turns do not lose
 * earlier steps' tokens when `last` resets on every model call).
 */
export class CodexTurnTokenUsageTracker {
  private baselineTotal: CodexUsageBreakdown | undefined
  private latestTotalSnapshot: CodexUsageBreakdown | undefined
  private latestUsage: ProviderTokenUsage | undefined
  private inferBaselineOnFirstUpdate = false

  /** Capture baseline cumulative totals when resuming a thread across turns. */
  setBaseline(total: CodexUsageBreakdown | undefined): void {
    this.baselineTotal = total
    if (total !== undefined) {
      this.inferBaselineOnFirstUpdate = false
    }
  }

  /**
   * For resumed threads where prior totals were not known upfront, infer the
   * prior-turn baseline as `total - last` on the first turn notification so
   * prior turns' cumulative tokens are not counted into the resumed turn.
   */
  enableResumedBaselineInference(): void {
    if (this.baselineTotal === undefined) {
      this.inferBaselineOnFirstUpdate = true
    }
  }

  /** Extract and store a baseline from a pre-turn `thread/tokenUsage/updated` or `thread/resume` payload. */
  captureBaselineFromPayload(payload: unknown): boolean {
    const record = asRecord(payload)
    const tokenUsage = asRecord(record?.tokenUsage) ?? asRecord(asRecord(record?.thread)?.tokenUsage)
    const total = parseCodexUsageBreakdown(tokenUsage?.total)
    if (total === undefined) return false
    this.setBaseline(total)
    this.latestTotalSnapshot = total
    return true
  }

  /** Forgets every baseline and total, for a turn that moved to a different thread. */
  reset(): void {
    this.baselineTotal = undefined
    this.latestTotalSnapshot = undefined
    this.latestUsage = undefined
    this.inferBaselineOnFirstUpdate = false
  }

  /** Whether prior cumulative totals are known, so per-turn usage is a true delta. */
  get hasBaseline(): boolean {
    return this.baselineTotal !== undefined
  }

  get latestTotal(): CodexUsageBreakdown | undefined {
    return this.latestTotalSnapshot
  }

  get current(): ProviderTokenUsage | undefined {
    return this.latestUsage
  }

  update(params: unknown): ProviderTokenUsage | undefined {
    const tokenUsage = asRecord(asRecord(params)?.tokenUsage)
    if (tokenUsage === undefined) return undefined

    const total = parseCodexUsageBreakdown(tokenUsage.total)
    const last = parseCodexUsageBreakdown(tokenUsage.last)
    if (total !== undefined) {
      this.latestTotalSnapshot = total
      if (this.inferBaselineOnFirstUpdate && this.baselineTotal === undefined && last !== undefined) {
        this.baselineTotal = {
          inputTokens: inferBaselineComponent(total.inputTokens, last.inputTokens),
          outputTokens: inferBaselineComponent(total.outputTokens, last.outputTokens),
          cachedInputTokens: inferBaselineComponent(total.cachedInputTokens, last.cachedInputTokens),
          reasoningTokens: inferBaselineComponent(total.reasoningTokens, last.reasoningTokens),
          totalTokens: inferBaselineComponent(total.totalTokens, last.totalTokens),
        }
        this.inferBaselineOnFirstUpdate = false
      }
    }

    const contextLimit = firstNumber(
      tokenUsage.modelContextWindow,
      tokenUsage.model_context_window,
    )
    // Context fill comes from the most recent request's total tokens (`last`), falling back to `total`.
    const contextTokens = last?.totalTokens ?? total?.totalTokens

    const inputTokens =
      deltaOrValue(total?.inputTokens, this.baselineTotal?.inputTokens) ?? last?.inputTokens
    const outputTokens =
      deltaOrValue(total?.outputTokens, this.baselineTotal?.outputTokens) ?? last?.outputTokens
    const cachedInputTokens =
      deltaOrValue(total?.cachedInputTokens, this.baselineTotal?.cachedInputTokens) ??
      last?.cachedInputTokens
    const reasoningTokens =
      deltaOrValue(total?.reasoningTokens, this.baselineTotal?.reasoningTokens) ??
      last?.reasoningTokens

    if (
      inputTokens === undefined &&
      outputTokens === undefined &&
      contextTokens === undefined &&
      contextLimit === undefined
    ) {
      return undefined
    }

    const next: ProviderTokenUsage = {
      inputTokens: inputTokens ?? 0,
      outputTokens: outputTokens ?? 0,
      ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }),
      ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
      ...(contextTokens === undefined ? {} : { contextTokens }),
      ...(contextLimit === undefined ? {} : { contextLimit }),
    }
    this.latestUsage = next
    return next
  }
}

export function parseCodexTokenUsage(params: unknown): ProviderTokenUsage | undefined {
  return new CodexTurnTokenUsageTracker().update(params)
}
