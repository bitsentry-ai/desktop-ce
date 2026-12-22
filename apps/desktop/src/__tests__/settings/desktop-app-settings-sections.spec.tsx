// @vitest-environment jsdom

import { createElement } from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, useNavigate } from 'react-router-dom'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import * as DashboardLayoutModule from '@bitsentry-ce/components/layout/DashboardLayout'
import * as AppearanceSettingsModule from '@bitsentry-ce/components/settings/AppearanceSettingsSection'
import { DesktopAppSettingsScaffold } from '@bitsentry-ce/components/desktop/DesktopAppSettingsScaffold'
import { spyOnTranslation } from '../helpers/spyOnTranslation'

spyOnTranslation((key) => key)
vi.spyOn(DashboardLayoutModule, 'default').mockImplementation(({ children }) => createElement('main', null, children))
vi.spyOn(AppearanceSettingsModule, 'AppearanceSettingsSection').mockReturnValue(
  createElement('input', { 'aria-label': 'Unsaved settings input', defaultValue: '' }),
)

function UpdatesLink() {
  const navigate = useNavigate()
  return createElement('button', { type: 'button', onClick: () => { void navigate('/app-settings#updates') } }, 'Nested updates')
}

beforeAll(() => {
  Element.prototype.scrollIntoView = () => undefined
})

afterEach(cleanup)

describe('DesktopAppSettingsScaffold sections', () => {
  it('keeps edited settings mounted when only the nested hash target changes', () => {
    render(
      <MemoryRouter initialEntries={['/app-settings#appearance']}>
        <DesktopAppSettingsScaffold primaryAgent={null} isPrimarySelectionPending={false} onSetPrimaryAgent={() => undefined} />
        <UpdatesLink />
      </MemoryRouter>,
    )
    fireEvent.change(screen.getByLabelText('Unsaved settings input'), { target: { value: 'Keep this edit' } })

    fireEvent.click(screen.getByRole('button', { name: 'Nested updates' }))

    expect(screen.getByLabelText('Unsaved settings input')).toHaveProperty('value', 'Keep this edit')
  })
})
