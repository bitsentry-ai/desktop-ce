// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { UsageBarChart } from '@bitsentry-ce/components/usage/UsageBarChart'
import type { UsageSeriesPoint } from '@bitsentry-ce/components/usage/agent-usage-totals'

function point(day: number, values: Partial<UsageSeriesPoint['values']>): UsageSeriesPoint {
  const full = { claude_code: 0, codex: 0, opencode: 0, antigravity: 0, ...values }
  const total = full.claude_code + full.codex + full.opencode + full.antigravity
  return { start: Date.UTC(2026, 11, day), values: full, total, costUsd: total, processedTokens: total, costKnown: true }
}

function renderChart(points: UsageSeriesPoint[]) {
  return render(
    <UsageBarChart
      points={points}
      label="Cost per day by coding agent, last 7 days"
      formatValue={(value) => `$${String(value)}`}
      formatAxisLabel={(start) => `D${String(new Date(start).getUTCDate())}`}
      formatTooltipLabel={(start) => `Dec ${String(new Date(start).getUTCDate())}`}
    />,
  )
}

afterEach(cleanup)

describe('UsageBarChart', () => {
  it('draws one column per point, labelled for screen readers', () => {
    renderChart([point(8, { codex: 1 }), point(9, {}), point(10, { claude_code: 2 })])
    const chart = screen.getByRole('group', { name: 'Cost per day by coding agent, last 7 days' })
    expect(screen.getAllByTestId('usage-chart-column')).toHaveLength(3)
    expect(within(chart).getAllByRole('img').map((column) => column.getAttribute('aria-label'))).toEqual([
      'Dec 8, $1',
      'Dec 9, $0',
      'Dec 10, $2',
    ])
    expect(screen.getByText('D8')).toBeTruthy()
    expect(screen.getByText('D9')).toBeTruthy()
    expect(screen.getByText('D10')).toBeTruthy()
  })

  it('stacks agents bottom up in the fixed order, whatever their size', () => {
    renderChart([point(8, { claude_code: 9, codex: 1, opencode: 3 })])
    const column = screen.getByTestId('usage-chart-column')
    const segments = [...column.querySelectorAll('[data-provider]')]
    expect(segments.map((segment) => segment.getAttribute('data-provider'))).toEqual(['codex', 'claude_code', 'opencode'])
    expect(segments.at(-1)?.tagName.toLowerCase()).toBe('path')
    expect(segments[0]?.getAttribute('fill')).toBe('hsl(var(--chart-1))')
    expect(segments[1]?.getAttribute('fill')).toBe('hsl(var(--chart-2))')
  })

  it('shows the date, total and each agent on hover and on keyboard focus', () => {
    renderChart([point(8, { claude_code: 9, codex: 1 }), point(9, { codex: 4 })])
    const [first, second] = screen.getAllByTestId('usage-chart-column')
    fireEvent.mouseEnter(first as Element)
    const tooltip = screen.getByRole('tooltip')
    expect(tooltip.textContent).toContain('Dec 8 · $10')
    expect(within(tooltip).getByText('Claude Code')).toBeTruthy()
    expect(within(tooltip).getByText('$9')).toBeTruthy()
    expect(within(tooltip).getByText('Codex')).toBeTruthy()

    fireEvent.focus(second as Element)
    expect(screen.getByRole('tooltip').textContent).toContain('Dec 9 · $4')
    fireEvent.blur(second as Element)
    expect(screen.queryByRole('tooltip')).toBeNull()
  })

  it('moves between columns with the arrow keys and keeps one tab stop', () => {
    renderChart([point(8, { codex: 1 }), point(9, { codex: 2 }), point(10, { codex: 3 })])
    const columns = screen.getAllByTestId('usage-chart-column')
    expect(columns.map((column) => column.getAttribute('tabindex'))).toEqual(['0', '-1', '-1'])
    columns[0]?.focus()
    fireEvent.keyDown(screen.getByRole('group'), { key: 'ArrowRight' })
    expect(document.activeElement).toBe(columns[1])
    expect(screen.getByRole('tooltip').textContent).toContain('Dec 9')
  })

  it('ties the tooltip to the focused column', () => {
    renderChart([point(8, { codex: 1 }), point(9, { codex: 2 })])
    const [, second] = screen.getAllByTestId('usage-chart-column')
    fireEvent.focus(second as Element)
    const tooltip = screen.getByRole('tooltip')
    expect(tooltip.id).not.toBe('')
    expect(second?.getAttribute('aria-describedby')).toBe(tooltip.id)
  })

  it('keeps a tab stop on the chart when the range shrinks below the focused column', () => {
    const days = Array.from({ length: 30 }, (_, index) => point(index + 1, { codex: index + 1 }))
    const view = renderChart(days)
    fireEvent.focus(screen.getAllByTestId('usage-chart-column')[20] as Element)
    fireEvent.blur(screen.getAllByTestId('usage-chart-column')[20] as Element)

    view.rerender(
      <UsageBarChart
        points={days.slice(0, 7)}
        label="Cost per day by coding agent, last 7 days"
        formatValue={(value) => `$${String(value)}`}
        formatAxisLabel={(start) => `D${String(new Date(start).getUTCDate())}`}
        formatTooltipLabel={(start) => `Dec ${String(new Date(start).getUTCDate())}`}
      />,
    )

    const tabStops = screen.getAllByTestId('usage-chart-column').map((column) => column.getAttribute('tabindex'))
    expect(tabStops.filter((value) => value === '0')).toHaveLength(1)
    expect(tabStops.at(-1)).toBe('0')
  })

  it('never draws a stacked bar above the top gridline, however small its segments', () => {
    renderChart([point(8, { codex: 0.001, claude_code: 0.001, opencode: 0.001, antigravity: 999.997 })])
    const tops = [...screen.getByTestId('usage-chart-column').querySelectorAll('[data-provider]')].map((segment) => {
      const y = segment.getAttribute('y')
      if (y !== null) return Number(y)
      const match = /Q[-\d.]+,([-\d.]+)/.exec(segment.getAttribute('d') ?? '')
      return Number(match?.[1])
    })
    expect(tops).toHaveLength(4)
    for (const top of tops) expect(top).toBeGreaterThanOrEqual(6 - 1e-9)
  })

  it('renders an empty chart with no columns', () => {
    renderChart([])
    expect(screen.getByRole('group')).toBeTruthy()
    expect(screen.queryAllByTestId('usage-chart-column')).toHaveLength(0)
  })
})
