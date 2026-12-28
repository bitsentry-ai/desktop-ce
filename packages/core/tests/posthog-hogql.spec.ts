import { expect, it } from 'vitest'
import { buildPostHogIssueRecord, mergePostHogIssuesByRecency, rowToObject } from '../src/features/error-sources/posthog-hogql'

it('preserves a missing trailing HogQL column in issue metadata', () => {
  const row = rowToObject(['abc', '17'], ['fingerprint', 'project_id', 'environment'])
  const issue = buildPostHogIssueRecord(row)

  expect(issue.id).toBe('17:abc')
  expect(issue.environment).toBeNull()
  expect(issue.tags).toStrictEqual([['project', '17']])
  const page = mergePostHogIssuesByRecency([{ projectId: '17', issues: [{ issue }], hasMore: false }], 1)
  expect(page.issues[0].metadata).toBe(row)
  expect(row).toStrictEqual({ fingerprint: 'abc', project_id: '17', environment: undefined })
})

it('returns to the issues of a quieter project that did not fit on the page', () => {
  const cursor = (fingerprint: string, timestamp: string) => ({ fingerprint, timestamp })
  const page = mergePostHogIssuesByRecency([
    { projectId: 'busy', issues: [{ issue: { lastSeen: '2026-12-02T00:00:00Z' }, cursor: cursor('a', '2026-12-02') }], lastRawCursor: cursor('a', '2026-12-02'), hasMore: false },
    { projectId: 'quiet', issues: [{ issue: { lastSeen: '2026-12-01T00:00:00Z' }, cursor: cursor('b', '2026-12-01') }], lastRawCursor: cursor('b', '2026-12-01'), hasMore: false },
    { projectId: 'invalid-rows', issues: [], lastRawCursor: cursor('c', '2026-12-01'), hasMore: true },
  ], 1)

  expect(page.hasMore).toBe(true)
  expect(page.nextCursors).toEqual({ busy: cursor('a', '2026-12-02'), 'invalid-rows': cursor('c', '2026-12-01') })
})
