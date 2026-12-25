// @vitest-environment jsdom

import { useState } from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'

import { collectRuntimeParameters } from '@bitsentry-ce/components/desktop/runbook/editorStateHelpers'
import { RunbookActionParametersSection } from '@bitsentry-ce/components/desktop/runbook/RunbookActionParametersSection'
import { RunbookRunDialog } from '@bitsentry-ce/components/desktop/runbook/RunbookRunDialog'
import { StepList } from '@bitsentry-ce/components/investigation/KnowledgeExecutionPanel'
import RunbookProposalArtifact from '@bitsentry-ce/components/investigation/RunbookProposalArtifact'
import type { RunbookActionRecord } from '@bitsentry-ce/components/services'
import type { RunbookAuthoringProposalReview } from '@bitsentry-ce/components/services/contracts'
import { TooltipProvider } from '@bitsentry-ce/components/ui/tooltip'
import { createAgentServicePort } from './helpers/createAgentServicePort'
import { spyOnTranslation } from './helpers/spyOnTranslation'

spyOnTranslation((key) => key)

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

const step = (type: RunbookActionRecord['type'], raw: boolean): RunbookActionRecord =>
  ({ id: `${type}-${String(raw)}`, type, title: 'Step', parameters: [{ id: 'param-1', key: 'service', raw }] })
const noop = () => undefined

const rawToggle = () => screen.queryByRole<HTMLInputElement>('checkbox', { name: 'runbooks.runbook.rawValue' })
const warning = () => screen.queryByText('runbooks.runbook.rawValuesCanRunAsCommands')
const stepWarnings = () => screen.queryAllByText('common.incidentArtifactsRail.proposal.risk.raw')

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

  it.each(['shell', 'http', 'plugin'] as const)('shows a raw %s parameter that came from an agent proposal, and lets the author turn it off', (type) => {
    renderEditor(type, true)
    expect(rawToggle()?.checked).toBe(true)
    expect(warning()).not.toBeNull()

    fireEvent.click(rawToggle()!)
    expect(warning()).toBeNull()
    expect(screen.getByRole('status').textContent).toContain('"raw":false')
  })

  it('offers raw only where the value goes into a shell command', () => {
    renderEditor('http')

    expect(rawToggle()).toBeNull()
  })

  it.each([
    [[step('shell', true)], true],
    [[step('shell', true), step('http', false)], true],
    [[step('http', true)], true],
    [[step('plugin', true)], true],
    [[step('llm', true), step('shell', false)], false],
  ])('warns in the run dialog when a step takes the value as typed', (actions, warns) => {
    render(
      <RunbookRunDialog
        open
        runtimeParameters={collectRuntimeParameters({ id: 'runbook', title: '', description: '', createdAt: '', updatedAt: '', revisionNumber: 1, actions })}
        runtimeParameterValues={{}}
        visibleSecureParameters={new Set()}
        missingRuntimeRequiredParameterCount={0}
        onValueChange={noop}
        onToggleVisibility={noop}
        onCancel={noop}
        onSubmit={noop}
        t={(key) => key}
      />,
    )
    expect(warning() !== null).toBe(warns)
  })

  it('warns at the raw steps that a run approval lists', () => {
    render(<StepList actions={[step('shell', true), step('http', true), step('plugin', true), step('http', false), step('llm', true)]} revision={1} />)

    expect(stepWarnings()).toHaveLength(3)
  })

  it('warns in a proposal that leaves a raw step unchanged', () => {
    const proposal: RunbookAuthoringProposalReview = {
      proposalId: 'proposal-2',
      artifactId: 'artifact-1',
      artifactVersion: 2,
      isLatest: true,
      status: 'pending_approval',
      approvalRequired: true,
      saved: false,
      kind: 'edit_existing_runbook',
      supportsOperationApproval: true,
      proposedRunbook: { id: 'runbook', title: 'Restart', description: '', revisionNumber: 2, actionCount: 1, actions: [{ id: 'step', type: 'shell', title: 'Restart', raw: true }] },
      validation: { valid: true, errors: [], warnings: [] },
      operationDiffs: [{ operationId: 'title', type: 'update_metadata', rationale: 'Rename.', riskLabels: [], before: null, after: null }],
      nextStep: '',
    }
    render(<RunbookProposalArtifact agent={createAgentServicePort({})} incidentId="incident" proposals={[proposal]} selectedProposal={proposal} onSelect={noop} onRefresh={() => Promise.resolve()} onRevisionRequested={noop} />)

    expect(stepWarnings()).toHaveLength(1)
  })
})
