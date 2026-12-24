// @vitest-environment jsdom

import { useState } from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'

import { RunbookActionParametersSection } from '@bitsentry-ce/components/desktop/runbook/RunbookActionParametersSection'
import type { RunbookActionRecord } from '@bitsentry-ce/components/services'
import { TooltipProvider } from '@bitsentry-ce/components/ui/tooltip'

function Editor({ initial }: { initial: RunbookActionRecord }) {
  const [action, setAction] = useState(initial)
  return (
    <TooltipProvider>
      <RunbookActionParametersSection
        action={action}
        parameters={action.parameters ?? []}
        parameterErrors={[]}
        globalVariables={[]}
        onActionChange={setAction}
        t={(key) => key}
      />
      <output>{JSON.stringify(action.parameters)}</output>
    </TooltipProvider>
  )
}

function renderEditor(type: RunbookActionRecord['type'], raw?: boolean) {
  render(<Editor initial={{ id: 'step-1', type, title: 'Step', parameters: [{ id: 'param-1', key: 'service', required: true, raw }] }} />)
}

const rawToggle = () => screen.queryByRole<HTMLInputElement>('checkbox', { name: 'runbooks.runbook.rawValue' })
const warning = () => screen.queryByText('runbooks.runbook.rawValuesCanRunAsCommands')

afterEach(cleanup)

describe('raw runbook parameters', () => {
  it('lets the author turn raw on and off, and warns while it is on', () => {
    renderEditor('shell')
    expect(rawToggle()?.checked).toBe(false)
    expect(warning()).toBeNull()

    fireEvent.click(rawToggle()!)
    expect(warning()).not.toBeNull()
    expect(screen.getByRole('status').textContent).toContain('"raw":true')

    fireEvent.click(rawToggle()!)
    expect(warning()).toBeNull()
    expect(screen.getByRole('status').textContent).toContain('"raw":false')
  })

  it('shows a raw parameter that came from an imported or proposed runbook', () => {
    renderEditor('shell', true)

    expect(rawToggle()?.checked).toBe(true)
    expect(warning()).not.toBeNull()
  })

  it('offers raw only where the value goes into a shell command', () => {
    renderEditor('http')

    expect(rawToggle()).toBeNull()
  })
})
