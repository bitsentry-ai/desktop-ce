// @vitest-environment jsdom

import { createElement } from 'react'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import * as DashboardLayoutModule from '@bitsentry-ce/components/layout/DashboardLayout'
import * as AppearanceSettingsModule from '@bitsentry-ce/components/settings/AppearanceSettingsSection'
import * as UpdateSettingsModule from '@bitsentry-ce/components/settings/UpdateSettingsSection'
import * as PluginsSettingsModule from '@bitsentry-ce/components/settings/PluginsSettingsSection'
import * as GlobalVariablesSettingsModule from '@bitsentry-ce/components/settings/GlobalVariablesSettingsSection'
import * as CodingAgentProvidersModule from '@bitsentry-ce/components/settings/CodingAgentProvidersSection'
import * as TelemetrySettingsModule from '@bitsentry-ce/components/settings/TelemetrySection'
import * as HelpSectionModule from '@bitsentry-ce/components/tutorial/HelpSection'
import * as ShortcutsModule from '@bitsentry-ce/components/shortcuts'
import * as ToastModule from '@bitsentry-ce/components/hooks/use-toast'
import { spyOnTranslation } from '../helpers/spyOnTranslation'

spyOnTranslation((key) => key)
vi.spyOn(DashboardLayoutModule, 'default').mockImplementation(({ children }) => createElement('main', null, children))

function stubSection(id: string) {
  return () => createElement('section', { id, 'data-testid': `section-${id}` }, id)
}

const extraSections = [{ labelKey: 'navigation.navbar.llmProviders', hash: 'llm-providers' }];
const additionalSection = createElement('section', { id: 'llm-providers', 'data-testid': 'section-llm-providers' });

vi.spyOn(AppearanceSettingsModule, 'AppearanceSettingsSection').mockReturnValue(createElement('div', { 'data-testid': 'appearance-rows' }))
vi.spyOn(UpdateSettingsModule, 'UpdateSettingsSection').mockReturnValue(null)
vi.spyOn(PluginsSettingsModule, 'PluginsSettingsSection').mockImplementation(stubSection('plugins'))
vi.spyOn(GlobalVariablesSettingsModule, 'GlobalVariablesSettingsSection').mockImplementation(stubSection('global-variables'))
vi.spyOn(CodingAgentProvidersModule, 'CodingAgentProvidersSection').mockImplementation(stubSection('coding-agents'))
vi.spyOn(TelemetrySettingsModule, 'TelemetrySection').mockImplementation(stubSection('telemetry'))
vi.spyOn(HelpSectionModule, 'HelpSection').mockReturnValue(createElement('div', { 'data-testid': 'help-tours' }))
vi.spyOn(ShortcutsModule, 'defaultNavigationCommands').mockReturnValue([])
vi.spyOn(ShortcutsModule, 'KeyboardShortcutsList').mockReturnValue(createElement('div', { 'data-testid': 'shortcut-list' }))
const toast = vi.fn()
vi.spyOn(ToastModule, 'useToast').mockReturnValue({ toasts: [], toast, dismiss: vi.fn() })

import { DesktopAppSettingsScaffold } from '@bitsentry-ce/components/desktop/DesktopAppSettingsScaffold'

function LocationProbe() {
  const location = useLocation()
  const navigate = useNavigate()
  return createElement('div', null,
    createElement('output', { 'data-testid': 'location' }, `${location.pathname}${location.hash}`),
    createElement('button', { type: 'button', onClick: () => { void navigate('/app-settings#updates') } }, 'Nested updates'),
    createElement('button', { type: 'button', onClick: () => { void navigate(-1) } }, 'Router back'),
    createElement('button', { type: 'button', onClick: () => { void navigate(1) } }, 'Router forward'),
  )
}

function renderSettings(initialEntry: string | string[], props: { withExtras?: boolean; initialIndex?: number } = {}) {
  return render(
    <MemoryRouter initialEntries={Array.isArray(initialEntry) ? initialEntry : [initialEntry]} initialIndex={props.initialIndex}>
      <DesktopAppSettingsScaffold
        primaryAgent={null}
        isPrimarySelectionPending={false}
        onSetPrimaryAgent={vi.fn()}
        helpSectionTourMarker="settings-help"
        appSettingsExtraSections={props.withExtras === true ? extraSections : undefined}
        additionalSections={props.withExtras === true ? additionalSection : undefined}
      />
      <LocationProbe />
    </MemoryRouter>,
  )
}

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn()
})

afterEach(() => {
  cleanup()
  toast.mockReset()
})

describe('DesktopAppSettingsScaffold sections', () => {
  it('shows only Appearance when there is no hash', () => {
    renderSettings('/app-settings')

    expect(screen.getByTestId('appearance-rows')).toBeTruthy()
    expect(screen.queryByTestId('section-plugins')).toBeNull()
    expect(screen.queryByTestId('section-coding-agents')).toBeNull()
  })

  it('shows the section the hash names, so sidebar links still land on it', () => {
    renderSettings('/app-settings#global-variables')

    expect(screen.getByTestId('section-global-variables')).toBeTruthy()
    expect(screen.queryByTestId('appearance-rows')).toBeNull()
    const current = screen
      .getAllByRole('link')
      .find((link) => link.getAttribute('aria-current') === 'page')
    expect(current?.getAttribute('href')).toBe('/app-settings#global-variables')
  })

  it('switches sections from the list and the narrow-screen picker through the hash', () => {
    renderSettings('/app-settings')

    fireEvent.click(screen.getByRole('link', { name: 'navigation.navbar.plugins' }))
    expect(screen.getByTestId('location').textContent).toBe('/app-settings#plugins')
    expect(screen.getByTestId('section-plugins')).toBeTruthy()

    fireEvent.change(screen.getByLabelText('settings.sectionNav.label'), {
      target: { value: 'danger-zone' },
    })
    expect(screen.getByTestId('location').textContent).toBe('/app-settings#danger-zone')
    expect(screen.getByRole('button', { name: 'settings.appSettings.resetDatabase' })).toBeTruthy()
  })

  it('scrolls the target section on router back and forward between top-level sections', async () => {
    const scrolled: Element[] = []
    vi.mocked(Element.prototype.scrollIntoView).mockReset().mockImplementation(function (this: Element) { scrolled.push(this) })
    renderSettings(['/app-settings#plugins', '/app-settings#global-variables'], { initialIndex: 1 })
    await waitFor(() => { expect(scrolled.length).toBeGreaterThan(0) })
    scrolled.length = 0

    fireEvent.click(screen.getByRole('button', { name: 'Router back' }))

    await waitFor(() => { expect(screen.getByTestId('location').textContent).toBe('/app-settings#plugins') })
    await waitFor(() => { expect(scrolled.at(-1)?.textContent).toContain('plugins') })

    fireEvent.click(screen.getByRole('button', { name: 'Router forward' }))

    await waitFor(() => { expect(screen.getByTestId('location').textContent).toBe('/app-settings#global-variables') })
    await waitFor(() => { expect(scrolled.at(-1)?.textContent).toContain('global-variables') })
  });

  it('keeps edited settings mounted when only the nested hash target changes', () => {
    vi.spyOn(AppearanceSettingsModule, 'AppearanceSettingsSection').mockReturnValue(createElement('input', { 'aria-label': 'Unsaved settings input', defaultValue: '' }))
    renderSettings('/app-settings#appearance')
    const input = screen.getByLabelText('Unsaved settings input')
    fireEvent.change(input, { target: { value: 'Keep this edit' } })

    fireEvent.click(screen.getByRole('button', { name: 'Nested updates' }))

    expect(screen.getByTestId('location').textContent).toBe('/app-settings#updates')
    expect(screen.getByLabelText('Unsaved settings input')).toBe(input)
    expect(screen.getByLabelText('Unsaved settings input')).toHaveProperty('value', 'Keep this edit')
    vi.spyOn(AppearanceSettingsModule, 'AppearanceSettingsSection').mockReturnValue(createElement('div', { 'data-testid': 'appearance-rows' }))
  })

  it('titles the page once, above the section list, with the section title under it', () => {
    renderSettings('/app-settings#danger-zone')

    expect(screen.getAllByRole('heading', { level: 1 }).map((heading) => heading.textContent)).toEqual([
      'settings.appSettings.settings',
    ])
    expect(screen.getByRole('heading', { level: 2, name: 'settings.appSettings.dangerZone' })).toBeTruthy()
  })

  it('keeps the help tour marker and shows host sections under their own hash', () => {
    const { unmount } = renderSettings('/app-settings#help')
    expect(document.querySelector('[data-tour="settings-help"]')).not.toBeNull()
    expect(screen.getByTestId('help-tours')).toBeTruthy()
    unmount()

    renderSettings('/app-settings#llm-providers', { withExtras: true })
    expect(screen.getByTestId('section-llm-providers')).toBeTruthy()
    expect(screen.queryByTestId('section-coding-agents')).toBeNull()
  })

  it('reports a failed database reset and lets the user try again', async () => {
    const captureDesktopAnalyticsEvent = vi.fn()
    render(
      <MemoryRouter initialEntries={['/app-settings#danger-zone']}>
        <DesktopAppSettingsScaffold
          primaryAgent={null}
          isPrimarySelectionPending={false}
          onSetPrimaryAgent={vi.fn()}
          captureDesktopAnalyticsEvent={captureDesktopAnalyticsEvent}
          helpSectionTourMarker="settings-help"
        />
      </MemoryRouter>,
    )

    fireEvent.click(screen.getByRole('button', { name: 'settings.appSettings.resetDatabase' }))
    fireEvent.change(screen.getByPlaceholderText('settings.appSettings.databaseResetConfirmationText'), {
      target: { value: 'settings.appSettings.databaseResetConfirmationText' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'settings.appSettings.deleteAndRecreateDatabase' }))

    await waitFor(() => {
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({ variant: 'destructive', title: 'settings.appSettings.resetFailed' }),
      )
    })
    const confirm = await screen.findByRole('button', { name: 'settings.appSettings.deleteAndRecreateDatabase' })
    expect((confirm as HTMLButtonElement).disabled).toBe(false)
    expect(captureDesktopAnalyticsEvent).not.toHaveBeenCalledWith('desktop_database_reset_confirmed')
  })
})
