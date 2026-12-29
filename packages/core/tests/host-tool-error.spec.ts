import { describe, expect, it } from 'vitest'

import { parseHostToolError } from '../src/shared/parse-host-tool-error'

const INVALID_ARGUMENTS = JSON.stringify({
  code: 'INVALID_TOOL_ARGUMENTS',
  message: 'Invalid arguments for propose_runbook_edit. Correct the fields and retry.',
  toolName: 'propose_runbook_edit',
  issues: [
    {
      path: 'operations.0.action.connectorId',
      message: 'Connector action requires a connectorId and connectorActionId.',
    },
  ],
})

describe('parseHostToolError', () => {
  it('leads with the sentence and keeps the field paths out of it', () => {
    const parsed = parseHostToolError(INVALID_ARGUMENTS)

    expect(parsed.summary).toBe(
      'Invalid arguments for propose_runbook_edit. Correct the fields and retry.',
    )
    expect(parsed.summary).not.toContain('operations.0.action.connectorId')
    expect(parsed).toMatchObject({
      code: 'INVALID_TOOL_ARGUMENTS',
      structured: true,
      issues: [
        {
          path: 'operations.0.action.connectorId',
          message: 'Connector action requires a connectorId and connectorActionId.',
        },
      ],
    })
  })

  it('passes a plain error sentence through unchanged', () => {
    expect(parseHostToolError('Runbook not found')).toEqual({
      summary: 'Runbook not found',
      issues: [],
      structured: false,
      raw: 'Runbook not found',
    })
  })

  it('shows unrecognized json rather than inventing a summary', () => {
    const foreign = '{"detail":"upstream exploded"}'

    expect(parseHostToolError(foreign)).toEqual({
      summary: foreign,
      issues: [],
      structured: false,
      raw: foreign,
    })
  })
})
