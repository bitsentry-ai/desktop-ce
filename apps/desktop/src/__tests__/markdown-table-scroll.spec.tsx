// @vitest-environment jsdom

import React from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MarkdownContent } from '@bitsentry-ce/components/markdown'
import { initI18nForTests } from './helpers/initI18nForTests'

initI18nForTests()

const tableMarkdown = [
  '| Issue | Source | Last Seen | Error Description | Root Cause Analysis |',
  '|---|---|---:|---|---|',
  '| SERVER-287 | Jagad Sentry | 2026-05-30 00:36:33 | Currency lookup failed | Missing or inactive currency record |',
].join('\n')

function sizeScroller(scroller: HTMLElement) {
  Object.defineProperty(scroller, 'clientWidth', {
    configurable: true,
    value: 320,
  })
  Object.defineProperty(scroller, 'scrollWidth', {
    configurable: true,
    value: 960,
  })
}

describe('MarkdownContent table scrolling', () => {
  it('keeps native horizontal table scroll stable across unrelated parent rerenders', () => {
    const renderMarkdown = (tick: number) => (
      <div data-rerender-tick={tick}>
        <MarkdownContent content={tableMarkdown} />
      </div>
    )

    const { rerender } = render(renderMarkdown(0))
    const scroller = screen.getByRole('region', {
      name: 'Scrollable table',
    })
    sizeScroller(scroller)

    scroller.scrollLeft = 180
    fireEvent.scroll(scroller)
    expect(scroller.scrollLeft).toBe(180)

    rerender(renderMarkdown(1))

    const rerenderedScroller = screen.getByRole('region', {
      name: 'Scrollable table',
    })
    sizeScroller(rerenderedScroller)

    expect(rerenderedScroller).toBe(scroller)
    expect(rerenderedScroller.scrollLeft).toBe(180)
  })
})

describe('MarkdownContent wide tables', () => {
  const widths = { scroll: 960, client: 320 }

  function sizeEveryScroller() {
    vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockImplementation(() => widths.scroll)
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => widths.client)
  }

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('offers to expand a table wider than the reply and shows it whole in a dialog', () => {
    widths.scroll = 960
    sizeEveryScroller()
    render(<MarkdownContent content={tableMarkdown} />)

    fireEvent.click(screen.getByRole('button', { name: 'Expand table' }))

    const dialog = screen.getByRole('dialog', { name: 'Full table' })
    expect(dialog.querySelector('table')?.textContent).toContain('Missing or inactive currency record')
  })

  it('offers nothing for a table that fits', () => {
    widths.scroll = 320
    sizeEveryScroller()
    render(<MarkdownContent content={tableMarkdown} />)

    expect(screen.queryByRole('button', { name: 'Expand table' })).toBeNull()
  })
})
