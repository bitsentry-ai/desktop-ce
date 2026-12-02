import { expect, it } from 'vitest'
import { buildPostHogIssueRecord, rowToObject } from '../src/features/error-sources/posthog-hogql'

it('preserves a missing trailing HogQL column in issue metadata', () => {
  const row = rowToObject(['abc', '17'], ['fingerprint', 'project_id', 'environment'])
  const issue = buildPostHogIssueRecord(row)

  expect(issue.id).toBe('17:abc')
  expect(issue.environment).toBeNull()
  expect(issue.tags).toStrictEqual([['project', '17']])
  expect(issue.metadata).toBe(row)
  expect(row).toStrictEqual({ fingerprint: 'abc', project_id: '17', environment: undefined })
})
