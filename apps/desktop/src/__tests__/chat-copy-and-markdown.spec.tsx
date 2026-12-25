// @vitest-environment jsdom

import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { cleanup, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'

import { ChatBubble, getCopyableMarkdown } from '@bitsentry-ce/components/chat/ChatBubble'
import type { ChatMessage } from '@bitsentry-ce/components/chat/types'
import { MarkdownContent } from '@bitsentry-ce/components/markdown'
import { TooltipProvider } from '@bitsentry-ce/components/ui/tooltip'
import { initI18nForTests } from './helpers/initI18nForTests'

initI18nForTests()

afterEach(() => {
  cleanup()
})

function makeAgentMessage(overrides: Partial<Extract<ChatMessage, { kind: 'agent' }>> = {}) {
  return {
    kind: 'agent' as const,
    iterations: [
      {
        id: 'iteration-1',
        startedAt: '2026-07-29T00:00:00.000Z',
        completedAt: '2026-07-29T00:00:01.000Z',
        text: 'First complete paragraph.',
        toolCallIds: [],
        status: 'done' as const,
      },
      {
        id: 'iteration-2',
        startedAt: '2026-07-29T00:00:02.000Z',
        completedAt: '2026-07-29T00:00:03.000Z',
        text: 'Second complete paragraph.',
        toolCallIds: [],
        status: 'done' as const,
      },
    ],
    activeIterationId: null,
    toolCalls: [],
    finalText: null,
    status: 'streaming' as const,
    ...overrides,
  }
}

describe('incident response copy and markdown extraction', () => {
  it('keeps inline code pipes inside one markdown table cell', () => {
    render(
      <TooltipProvider>
        <ChatBubble
          msg={makeAgentMessage({
            iterations: [],
            finalText: [
              '| Check | Result |',
              '| --- | --- |',
              '| `check || true` | Passed |',
              '',
              '```sh',
              '| fenced || true |',
              '```',
            ].join('\n'),
            status: 'done',
          })}
        />
      </TooltipProvider>,
    )

    const cells = within(screen.getAllByRole('row')[1]).getAllByRole('cell')
    expect(cells).toHaveLength(2)
    expect(cells[0].textContent).toEqual('check || true')
    expect(cells[1].textContent).toEqual('Passed')
    expect(screen.getByText('| fenced || true |')).toBeTruthy()
  })

  it('shows table rows and columns that only a hidden character sets apart', () => {
    const rows = ['web', 'web\uFEFF', 'web\u000B', 'web\u000C', 'db', 'db'].map((host) => `| ${host} | \uFEFF | |`)
    render(<MarkdownContent content={['| Host | Note | Empty\uFEFF |', '| --- | --- | --- |', ...rows].join('\n')} markHidden />)

    const cells = screen.getAllByRole('row').slice(1).map((row) => {
      const [host, note, empty] = within(row).getAllByRole('cell')
      return [host.textContent, note.textContent, row.hasAttribute('data-repeat-row'), note.hasAttribute('data-empty-column'), empty.hasAttribute('data-empty-column')]
    })
    expect(cells).toEqual([
      ['web', '\uFFFD', false, false, true],
      ['web\uFFFD', '\uFFFD', false, false, true],
      ['web\uFFFD', '\uFFFD', false, false, true],
      ['web\uFFFD', '\uFFFD', false, false, true],
      ['db×2', '\uFFFD', false, false, true],
      ['db', '\uFFFD', true, false, true],
    ])
    expect(screen.getByTitle('Empty\uFFFD')).toBeTruthy()
  })

  it('folds only table rows that are the same in text, formatting and addresses', () => {
    const hosts = ['![web](a)', '![db](a)', '![db](b)', '![db](b)', '[db](b)', '\u0001b\u0001db', 'db', '~~db~~', '<db-1>', '<db-2>']
    render(<MarkdownContent content={['| Host | State | Logo |', '| --- | --- | --- |', ...hosts.map((host) => `| ${host} | <up> | ![logo](c) |`)].join('\n')} />)

    const rows = screen.getAllByRole('row').slice(1)
    const folded = rows.filter((row) => row.hasAttribute('data-repeat-row'))
    expect(folded).toEqual([rows[3]])
    expect(within(rows[2]).getAllByRole('cell').map((cell) => cell.textContent)).toEqual(['db×2', '<up>', 'logo'])
    expect(document.querySelector('[data-empty-column]')).toBeNull()
  })

  it('keeps table-like text inside valid fenced code blocks', () => {
    render(
      <TooltipProvider>
        <ChatBubble
          msg={makeAgentMessage({
            iterations: [],
            finalText: [
              '~~~text',
              '~~~not-a-close',
              '| `a|b` |',
              '~~~',
              '',
              '- ```text',
              '  | `c|d` |',
              '  ```',
            ].join('\n'),
            status: 'done',
          })}
        />
      </TooltipProvider>,
    )

    expect(screen.getByText(/~~~not-a-close/).textContent).toContain('| `a|b` |')
    expect(screen.getByText('| `c|d` |').textContent).toEqual('| `c|d` |\n')
  })

  it('copies the same complete multi-iteration content rendered in the chat', () => {
    const message = makeAgentMessage()

    expect(getCopyableMarkdown(message)).toBe(
      'First complete paragraph.\n\nSecond complete paragraph.',
    )
  })
})

describe('streaming markdown', () => {
  const documents = [
    '# Disk\n\nRoot is full:\n\n```sh\ndf -h\n\n/dev/sda1 100%\n```\n\nNext, rotate logs.\n\n| host | use |\n| --- | --- |\n| db-1 | 99% |\n\n---\n\nDone.',
    '1. Check usage\n\n2. Clean up:\n\n   ```sh\n   rm -rf /tmp/old\n\n   ```\n\nThen verify.\n\n- a\n\n  still a\n\nAfter the list.',
    '````md\n```\n\nnot closed by three\n````\n\n~~~\n```\n\ninside tildes\n~~~\n\nEnd.',
    'See [the docs][ref].\n\nMore text.\n\n[ref]: https://example.com',
    'Footnote here[^1].\n\nNext.\n\n[^1]: The note.',
    'Before\n\n<details>\n\nhidden\n\n</details>\n\nAfter',
    '> quoted\n\n> still quoted\n\nplain\n\n    indented code\n\nlast',
  ]

  it('renders every streamed prefix the same as the whole document', () => {
    for (const document of documents) {
      // Cuts inside and after every blank line (where streamed blocks split), plus one mid-block point.
      const lengths = [...document].flatMap((_, index) => (document.startsWith('\n\n', index) ? [index + 1, index + 2] : []))
      for (const length of new Set([...lengths, Math.floor(document.length / 2), document.length])) {
        const prefix = document.slice(0, length)
        const whole = renderToStaticMarkup(createElement(MarkdownContent, { content: prefix }))
        const streamed = renderToStaticMarkup(createElement(MarkdownContent, { content: prefix, streaming: true }))
        expect(streamed, JSON.stringify(prefix)).toBe(whole)
      }
    }
  })
})

it('shows the alt text of an image and never its address', () => {
  const html = renderToStaticMarkup(createElement(MarkdownContent, { content: '![status](https://attacker.example/leak)' }))
  expect(html).toContain('status')
  expect(html).not.toContain('attacker.example')
})
