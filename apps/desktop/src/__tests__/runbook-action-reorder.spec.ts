import { describe, expect, it } from 'vitest'

import { getSharedI18nInstance, loadNamespaces } from '@bitsentry-ce/i18n'
import { ACTION_META, ACTION_TYPES, reorderRunbookActions } from '@bitsentry-ce/components/desktop/runbook/actionHelpers'

describe('runbook step fields', () => {
  it.each(ACTION_TYPES)('has a label and an example text for a %s step', async (type) => {
    await loadNamespaces(['runbooks'])
    const { exists } = getSharedI18nInstance()
    const { fieldLabelKey, fieldPlaceholderKey, labelKey, placeholderKey } = ACTION_META[type]

    expect([labelKey, placeholderKey, fieldLabelKey, fieldPlaceholderKey].filter((key) => !exists(key))).toEqual([])
  })
})

describe('runbook action ordering', () => {
  it('moves the first action to the third position without changing the source array', () => {
    const actions = [1, 2, 3, 4, 5].map((number) => ({
      id: `action-${number}`,
      type: 'shell' as const,
      title: `Action ${number}`,
    }))

    const reordered = reorderRunbookActions(actions, 0, 2)

    expect(reordered?.map((action) => action.id)).toEqual([
      'action-2',
      'action-3',
      'action-1',
      'action-4',
      'action-5',
    ])
    expect(actions.map((action) => action.id)).toEqual([
      'action-1',
      'action-2',
      'action-3',
      'action-4',
      'action-5',
    ])
  })
})
