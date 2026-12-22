// @vitest-environment jsdom

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { getSharedI18nInstance } from '@bitsentry-ce/i18n'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { spyOnTranslation } from './helpers/spyOnTranslation'

spyOnTranslation((key, options) => options?.count === undefined ? key : `${key}:${String(options.count)}`)

import { HelpSection, type HelpTourGroup } from '@bitsentry-ce/components/tutorial/HelpSection'
import { isTourCompleted, resetTourProgress, startTourDefinition } from '@bitsentry-ce/components/tutorial/useTour'
import type { TourDefinition } from '@bitsentry-ce/components/tutorial/tour-definitions'

const french: unknown = JSON.parse(readFileSync(resolve(process.cwd(), '../../packages/i18n/src/locales/fr-FR/common.json'), 'utf8'))

function anchor(name: string): HTMLElement {
  const element = document.createElement('div')
  element.dataset.tour = name
  document.body.append(element)
  return element
}

const realPageTour: TourDefinition = {
  id: 'diagnosis',
  label: 'Diagnosis tour',
  description: 'Find problems',
  skipMissingTargets: true,
  steps: [
    { popover: { title: 'Intro' } },
    { element: '[data-tour="present"]', popover: { title: 'Present' } },
    { element: () => document.querySelector('[data-tour="missing"]') ?? document.body, popover: { title: 'Missing' } },
  ],
}

beforeEach(() => {
  vi.useFakeTimers()
  localStorage.clear()
})

afterEach(() => {
  const close = screen.queryByRole('button', { name: 'Close', hidden: true })
  if (close !== null) fireEvent.click(close)
  cleanup()
  document.body.innerHTML = ''
  vi.useRealTimers()
})

function tourTitle(): string | null {
  return document.getElementById('driver-popover-title')?.textContent ?? null
}

function dismiss() {
  fireEvent.click(screen.getByRole('button', { name: 'Close', hidden: true }))
}

async function clickNext() {
  fireEvent.click(screen.getByRole('button', { name: /^(?:Next →|Done)$/, hidden: true }))
  await act(async () => {
    await vi.advanceTimersByTimeAsync(500)
  })
}

async function run(tour: TourDefinition, opts?: Parameters<typeof startTourDefinition>[1]) {
  const started = startTourDefinition(tour, opts)
  await vi.advanceTimersByTimeAsync(4000)
  await started
}

describe('guided tour runner', () => {
  it('cancels a waiting start so no tour appears when its targets mount later', async () => {
    const controller = new AbortController()
    const started = startTourDefinition(realPageTour, { force: true, signal: controller.signal })

    controller.abort()
    anchor('present')
    await vi.advanceTimersByTimeAsync(4000)
    await started

    expect(screen.queryByRole('dialog', { hidden: true })).toBeNull()
  })

  it('destroys a running tour when its start signal aborts', async () => {
    anchor('present')
    const controller = new AbortController()
    await run(realPageTour, { force: true, signal: controller.signal })
    expect(tourTitle()).toBe('Intro')

    controller.abort()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500)
    })
    expect(screen.queryByRole('dialog', { hidden: true })).toBeNull()
    await run({ ...realPageTour, id: 'main', steps: [{ popover: { title: 'Other' } }] })

    expect(tourTitle()).toBe('Other')
    expect(isTourCompleted('diagnosis')).toBe(false)
  })

  it('leaves out steps whose target is not on the page', async () => {
    anchor('present')
    await run(realPageTour, { force: true })
    expect(tourTitle()).toBe('Intro')

    await clickNext()
    expect(tourTitle()).toBe('Present')
    await clickNext()

    expect(screen.queryByRole('dialog', { hidden: true })).toBeNull()
  })

  it('keeps every step of a preview tour, which does not ask to skip', async () => {
    anchor('present')
    await run({ ...realPageTour, skipMissingTargets: false }, { force: true })
    await clickNext()
    expect(tourTitle()).toBe('Present')

    await clickNext()

    expect(tourTitle()).toBe('Missing')
  })

  it('does not start a tour left with no steps', async () => {
    await run({ ...realPageTour, steps: [{ element: '[data-tour="missing"]', popover: { title: 'Missing' } }] }, { force: true })
    expect(screen.queryByRole('dialog', { hidden: true })).toBeNull()
  })

  it('prepares the page after navigating and before the first step', async () => {
    const calls: string[] = []
    const navigate = (path: string) => calls.push(`navigate ${path}`)
    await run(
      {
        ...realPageTour,
        route: '/runbooks',
        prepare: async (nav) => {
          calls.push('prepare')
          nav?.('/runbooks?id=1')
          anchor('present')
        },
      },
      { force: true, navigate },
    )
    expect(calls).toEqual(['navigate /runbooks', 'prepare', 'navigate /runbooks?id=1'])
    expect(tourTitle()).toBe('Intro')
  })

  it('stays on the real page when the tour is finished and records it as done', async () => {
    anchor('present')
    const navigate = vi.fn()
    await run({ ...realPageTour, route: '/diagnosis' }, { force: true, navigate })
    navigate.mockClear()

    await clickNext()
    await clickNext()

    expect(navigate).not.toHaveBeenCalled()
    expect(isTourCompleted('diagnosis')).toBe(true)
  })

  it('does not record a tour closed before its last step as done', async () => {
    anchor('present')
    await run(realPageTour, { force: true })
    await clickNext()
    expect(isTourCompleted('diagnosis')).toBe(false)

    dismiss()

    expect(isTourCompleted('diagnosis')).toBe(false)
  })

  it('does not bring back a tour the person closed, but starts it from Help', async () => {
    anchor('present')
    await run(realPageTour)
    dismiss()

    await run(realPageTour)
    expect(screen.queryByRole('dialog', { hidden: true })).toBeNull()

    await run(realPageTour, { force: true })
    expect(tourTitle()).toBe('Intro')
  })

  it('remembers a tour closed before its first step has faded in', async () => {
    anchor('present')
    await startTourDefinition({ ...realPageTour, steps: [{ element: '[data-tour="present"]', popover: { title: 'Present' } }] })
    dismiss()

    expect(isTourCompleted('diagnosis-closed')).toBe(true)
  })

  it('shows its buttons in the language of the app', async () => {
    anchor('present')
    const i18n = getSharedI18nInstance()
    i18n.addResourceBundle('fr-FR', 'common', french)
    await i18n.changeLanguage('fr-FR')
    try {
      await run(realPageTour, { force: true })
      expect(screen.getByRole('button', { name: 'Suivant →', hidden: true })).toBeTruthy()
      fireEvent.click(screen.getByRole('button', { name: 'Fermer', hidden: true }))
    } finally {
      await i18n.changeLanguage('en-US')
    }
  })

  it('leaves a preview page for the real page when the tour ends', async () => {
    anchor('present')
    const navigate = vi.fn()
    await run({ ...realPageTour, route: '/tour/results' }, { force: true, navigate })
    navigate.mockClear()

    dismiss()

    expect(navigate).toHaveBeenCalledWith('/results')
  })

  it('never interrupts a running tour with an automatic start', async () => {
    anchor('present')
    await run(realPageTour, { force: true })
    await run({ ...realPageTour, id: 'main', steps: [{ popover: { title: 'Other' } }] })
    expect(tourTitle()).toBe('Intro')
  })

  it('does not start a finished tour unless forced', async () => {
    anchor('present')
    await run(realPageTour, { force: true })
    await clickNext()
    await clickNext()
    await run(realPageTour)
    expect(screen.queryByRole('dialog', { hidden: true })).toBeNull()
    resetTourProgress('diagnosis')
    expect(isTourCompleted('diagnosis')).toBe(false)
  })
})

describe('Help section', () => {
  const groups: HelpTourGroup[] = [
    { id: 'start', title: 'Getting started', tours: [realPageTour] },
    { id: 'empty', title: 'Nothing here', tours: [] },
  ]

  it('lists tours by group without a step count, and hides empty groups', () => {
    render(<HelpSection groups={groups} />)
    expect(screen.getByRole('heading', { name: 'Getting started' })).toBeTruthy()
    expect(screen.queryByRole('heading', { name: 'Nothing here' })).toBeNull()
    expect(screen.getByText('Diagnosis tour')).toBeTruthy()
    expect(screen.queryByText(/stepCount/)).toBeNull()
    expect(screen.getByRole('button', { name: 'common.helpSection.start: Diagnosis tour' })).toBeTruthy()
  })

  it('shows a finished tour as done with a replay button, and updates when a tour ends', async () => {
    render(<HelpSection groups={groups} />)
    expect(screen.queryByText('common.helpSection.done')).toBeNull()
    anchor('present')
    fireEvent.click(screen.getByRole('button', { name: 'common.helpSection.start: Diagnosis tour' }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4000)
    })
    await act(async () => {
      await clickNext()
      await clickNext()
    })
    expect(screen.getByText('common.helpSection.done')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'common.helpSection.replay: Diagnosis tour' })).toBeTruthy()
  })

  it('groups the Desktop tours by task', () => {
    render(<HelpSection />)
    expect(
      screen.getAllByRole('heading').map((heading) => heading.textContent),
    ).toEqual([
      'common.helpSection.gettingStarted',
      'common.helpSection.investigate',
      'common.helpSection.automate',
    ])
  })
})
