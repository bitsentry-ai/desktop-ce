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
