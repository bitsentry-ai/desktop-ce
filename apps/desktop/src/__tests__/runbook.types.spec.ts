import { describe, expect, it } from 'vitest'

import {
  normalizeJournalTimeWindowParameterValues,
  normalizeRunbookParameterValues,
  parseRunbookIdleTimeoutForUpdate,
} from '@bitsentry-ce/core/features/runbooks/desktop-runbook-ce.types'

describe('runbook type normalization', () => {
  it('throws on invalid idle timeout updates but allows clearing', () => {
    expect(parseRunbookIdleTimeoutForUpdate('60')).toBe(60)
    expect(parseRunbookIdleTimeoutForUpdate('')).toBeUndefined()
    expect(() => parseRunbookIdleTimeoutForUpdate('9999')).toThrow(
      'Runbook idle timeout must be an integer from 0 to 1440 minutes',
    )
  })

  it('preserves raw ISO-like time window parameters during general normalization', () => {
    expect(
      normalizeRunbookParameterValues({
        ' since ': '2026-05-16T13:20:00',
        until: '2026-05-16T13:22:00Z',
        from: '2026-05-16T13:20:00',
        note: '  keep surrounding spaces  ',
      }),
    ).toEqual({
      since: '2026-05-16T13:20:00',
      until: '2026-05-16T13:22:00Z',
      from: '2026-05-16T13:20:00',
      note: '  keep surrounding spaces  ',
    })
  })

  it('normalizes ISO-like time window parameters for journal-oriented shell actions', () => {
    expect(
      normalizeJournalTimeWindowParameterValues({
        ' since ': '2026-05-16T13:20:00',
        until: '2026-05-16T13:22:00Z',
        from: '2026-05-16T13:20:00',
      }),
    ).toEqual({
      since: '2026-05-16 13:20:00',
      until: '2026-05-16 13:22:00 UTC',
      from: '2026-05-16T13:20:00',
    })

    expect(
      normalizeJournalTimeWindowParameterValues({
        since: '2026-05-16T13:20:00+07:00',
      }),
    ).toEqual({
      since: '2026-05-16 06:20:00 UTC',
    })

    expect(
      normalizeJournalTimeWindowParameterValues({
        since: '1 hour ago',
      }),
    ).toEqual({
      since: '1 hour ago',
    })
  })
})
