// @vitest-environment jsdom

import { useState } from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import {
  SettingsMasterDetail,
  resolveSettingsSelection,
  type SettingsMasterDetailGroup,
} from '@bitsentry-ce/components/settings/SettingsMasterDetail'

const groups: SettingsMasterDetailGroup[] = [
  { id: 'connected', heading: 'Connected', items: [{ id: 'a', title: 'Alpha', meta: 'Signed in' }, { id: 'b', title: 'Beta' }] },
  { id: 'other', heading: 'Not connected', items: [{ id: 'c', title: 'Gamma', meta: 'Not installed', muted: true }] },
]

function Harness({ initial = null }: { initial?: string | null }) {
  const [selected, setSelected] = useState<string | null>(initial)
  const resolved = resolveSettingsSelection(groups, selected, 'b')
  return (
    <SettingsMasterDetail listLabel="Providers" groups={groups} selectedId={resolved} onSelect={setSelected}>
      <p>detail:{resolved}</p>
    </SettingsMasterDetail>
  )
}

afterEach(() => {
  cleanup()
})

describe('SettingsMasterDetail', () => {
  it('opens the preferred entry first and marks it as current', () => {
    render(<Harness />)
    expect(screen.getByText('detail:b')).toBeTruthy()
    expect(screen.getByRole('button', { name: /Beta/ }).getAttribute('aria-current')).toBe('true')
    expect(screen.getByRole('button', { name: /Alpha/ }).getAttribute('aria-current')).toBeNull()
  })

  it('falls back to the first entry when nothing is preferred', () => {
    expect(resolveSettingsSelection(groups, null, null)).toBe('a')
    expect(resolveSettingsSelection(groups, 'missing', 'also-missing')).toBe('a')
    expect(resolveSettingsSelection([], null, null)).toBeNull()
  })

  it('selects an entry on click', () => {
    render(<Harness />)
    fireEvent.click(screen.getByRole('button', { name: /Gamma/ }))
    expect(screen.getByText('detail:c')).toBeTruthy()
  })

  it('moves the selection and focus with the arrow keys across groups', () => {
    render(<Harness initial="b" />)
    const beta = screen.getByRole('button', { name: /Beta/ })
    beta.focus()
    fireEvent.keyDown(beta, { key: 'ArrowDown' })
    expect(screen.getByText('detail:c')).toBeTruthy()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: /Gamma/ }))
    fireEvent.keyDown(document.activeElement ?? beta, { key: 'ArrowDown' })
    expect(screen.getByText('detail:c')).toBeTruthy()
    fireEvent.keyDown(document.activeElement ?? beta, { key: 'Home' })
    expect(screen.getByText('detail:a')).toBeTruthy()
    fireEvent.keyDown(document.activeElement ?? beta, { key: 'ArrowUp' })
    expect(screen.getByText('detail:a')).toBeTruthy()
  })

  it('shows group headings and the state line of each entry', () => {
    render(<Harness />)
    expect(screen.getByText('Connected')).toBeTruthy()
    expect(screen.getByText('Not connected')).toBeTruthy()
    expect(screen.getByText('Not installed')).toBeTruthy()
    expect(screen.getByRole('navigation', { name: 'Providers' })).toBeTruthy()
  })

  it('stacks the list above the detail below the md breakpoint', () => {
    render(<Harness />)
    const frame = screen.getByTestId('settings-master-detail')
    expect(frame.className).toContain('grid-cols-1')
    expect(frame.className).toContain('md:grid-cols-[220px_minmax(0,1fr)]')
  })

  it('names each list group by its heading', () => {
    render(<Harness />)
    const connected = screen.getByRole('group', { name: 'Connected' })
    expect(connected.textContent).toContain('Alpha')
    expect(screen.getByRole('group', { name: 'Not connected' }).textContent).toContain('Gamma')
  })

  it('keeps the first entry reachable by Tab when the selection matches nothing', () => {
    render(
      <SettingsMasterDetail listLabel="Providers" groups={groups} selectedId="missing" onSelect={() => {}}>
        <p>detail</p>
      </SettingsMasterDetail>,
    )
    expect(screen.getByRole('button', { name: /Alpha/ }).getAttribute('tabindex')).toBe('0')
    expect(screen.getByRole('button', { name: /Beta/ }).getAttribute('tabindex')).toBe('-1')
  })
})
