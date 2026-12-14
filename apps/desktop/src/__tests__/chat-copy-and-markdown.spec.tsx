// @vitest-environment jsdom

import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { cleanup, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'

import { ChatBubble, getCopyableMarkdown } from '@bitsentry-ce/components/chat/ChatBubble'
import type { ChatMessage } from '@bitsentry-ce/components/chat/types'
import { getCodeText, MarkdownContent, normalizeMarkdownContent } from '@bitsentry-ce/components/markdown'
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
  it("shows JSON in a reply as readable fields and still copies the complete response", () => {
    const content =
      'Evaluation record\n\nPlugin evaluation\n\n```json\n[{"eligibility":"eligible","reviewRequired":true}]\n```\n\n```sh\necho hello\n```';
    const message = makeAgentMessage({
      iterations: [],
      finalText: content,
      status: "done",
    });
    const { container } = render(
      <TooltipProvider>
        <ChatBubble msg={message} collapsedJsonLabel="Lihat JSON" />
      </TooltipProvider>,
    );
    expect(screen.getByText("Evaluation record")).toBeTruthy();
    expect(screen.getByText("Eligible")).toBeTruthy();
    expect(screen.getByText("Review required")).toBeTruthy();
    expect(screen.queryByText("Lihat JSON")).toBeNull();
    expect(container.textContent).not.toContain('"eligibility"');
    expect(screen.getByText("echo hello").closest("details")).toBeNull();
    expect(getCopyableMarkdown(message)).toEqual(content);
  });

  it("reads desktop JSON the same way when no label is given", () => {
    const { container } = render(
      <TooltipProvider>
        <ChatBubble
          msg={makeAgentMessage({
            iterations: [],
            finalText: '```json\n{"value":1}\n```',
            status: "done",
          })}
        />
      </TooltipProvider>,
    );
    expect(screen.getByText("Value")).toBeTruthy();
    expect(container.textContent).not.toContain('{"value":1}');
  });

  it("shows host content under the reply text and above copy and the host's actions", () => {
    const { container } = render(
      <TooltipProvider>
        <ChatBubble
          msg={makeAgentMessage({ iterations: [], finalText: "Pick a runbook.", status: "done" })}
          actions={<button type="button">Helpful</button>}
        >
          <button type="button">Run</button>
        </ChatBubble>
      </TooltipProvider>,
    );
    const text = container.textContent;
    expect(text).toContain("Pick a runbook.");
    expect(text.indexOf("Pick a runbook.")).toBeLessThan(text.indexOf("Run"));
    expect(Array.from(container.querySelectorAll("button"), (button) => button.textContent || button.getAttribute("aria-label"))).toEqual([
      "Run",
      "Copy response as Markdown",
      "Helpful",
    ]);
  });

  it("shows no host content on a user message", () => {
    render(
      <ChatBubble msg={{ kind: "user", text: "Which runbook?" }}>
        <button type="button">Run</button>
      </ChatBubble>,
    );
    expect(screen.getByText("Which runbook?")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Run" })).toBeNull();
  });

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

  it('keeps code pipes in tables without outer pipes', () => {
    render(
      <TooltipProvider>
        <ChatBubble
          msg={makeAgentMessage({
            iterations: [],
            finalText: [
              'Command | Result',
              '--- | ---',
              '`check || true` | Passed',
              '`path\\` | Preserved',
            ].join('\n'),
            status: 'done',
          })}
        />
      </TooltipProvider>,
    )

    const rows = screen.getAllByRole('row')
    const commandCells = within(rows[1]).getAllByRole('cell')
    const pathCells = within(rows[2]).getAllByRole('cell')
    expect(commandCells).toHaveLength(2)
    expect(commandCells[0].textContent).toEqual('check || true')
    expect(commandCells[1].textContent).toEqual('Passed')
    expect(pathCells).toHaveLength(2)
    expect(pathCells[0].textContent).toEqual('path\\')
    expect(pathCells[1].textContent).toEqual('Preserved')
  })

  it('does not rewrite pipe-shaped prose or indented code', () => {
    render(
      <TooltipProvider>
        <ChatBubble
          msg={makeAgentMessage({
            iterations: [],
            finalText: ['| use `a|b` |', '', '    | `c|d` |'].join('\n'),
            status: 'done',
          })}
        />
      </TooltipProvider>,
    )

    expect(screen.getByText('a|b').textContent).toEqual('a|b')
    expect(screen.getByText('| `c|d` |').textContent).toEqual('| `c|d` |\n')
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

  it('does not treat invalid backtick fences as code blocks', () => {
    render(
      <TooltipProvider>
        <ChatBubble
          msg={makeAgentMessage({
            iterations: [],
            finalText: [
              '``` aa ```',
              '',
              '| Command | Result |',
              '| --- | --- |',
              '| `check || true` | Passed |',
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
  })

  it('closes list-nested fences at their content indentation', () => {
    render(
      <TooltipProvider>
        <ChatBubble
          msg={makeAgentMessage({
            iterations: [],
            finalText: [
              '-   ```text',
              '    | `a|b` |',
              '    ```',
              '',
              '| Command | Result |',
              '| --- | --- |',
              '| `check || true` | Passed |',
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
  })

  it('keeps inline code pipes inside a quoted markdown table cell', () => {
    render(
      <TooltipProvider>
        <ChatBubble
          msg={makeAgentMessage({
            iterations: [],
            finalText: [
              '> Command | Result',
              '> --- | ---',
              '> `check || true` | Passed',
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
  })

  it('does not use an inline-code pipe as a header separator', () => {
    const content = ['`Name|Kind`', '--- | ---', '`value|kind` | stable'].join('\n')

    expect(normalizeMarkdownContent(content)).toEqual(content)
  })

  it('keeps inline-code pipes in mixed table headers out of the column count', () => {
    render(
      <TooltipProvider>
        <ChatBubble
          msg={makeAgentMessage({
            iterations: [],
            finalText: [
              '| Command | `Expected|Actual` |',
              '| --- | --- |',
              '| `check || true` | Passed |',
            ].join('\n'),
            status: 'done',
          })}
        />
      </TooltipProvider>,
    )

    const rows = screen.getAllByRole('row')
    expect(within(rows[0]).getAllByRole('columnheader')).toHaveLength(2)
    expect(within(rows[1]).getAllByRole('cell')).toHaveLength(2)
    expect(within(rows[1]).getAllByRole('cell')[0].textContent).toEqual(
      'check || true',
    )
  })

  it('normalizes inline-code pipes in one-column tables', () => {
    render(
      <TooltipProvider>
        <ChatBubble
          msg={makeAgentMessage({
            iterations: [],
            finalText: ['| Command |', '| --- |', '| `check || true` |'].join(
              '\n',
            ),
            status: 'done',
          })}
        />
      </TooltipProvider>,
    )

    const cells = within(screen.getAllByRole('row')[1]).getAllByRole('cell')
    expect(cells).toHaveLength(1)
    expect(cells[0].textContent).toEqual('check || true')
  })

  it('normalizes inline-code pipes in a one-column table header', () => {
    render(
      <TooltipProvider>
        <ChatBubble
          msg={makeAgentMessage({
            iterations: [],
            finalText: ['| `A|B` |', '| --- |', '| value |'].join('\n'),
            status: 'done',
          })}
        />
      </TooltipProvider>,
    )

    expect(within(screen.getAllByRole('row')[0]).getAllByRole('columnheader')).toHaveLength(1)
    expect(screen.getByText('A|B').textContent).toEqual('A|B')
  })

  it('ends an unclosed list fence before a dedented table', () => {
    const content = [
      '- ```text',
      '  protected',
      '',
      '| Command | Result |',
      '| --- | --- |',
      '| `x|y` | Passed |',
    ].join('\n')

    expect(normalizeMarkdownContent(content)).toContain('| `x\\|y` | Passed |')
  })

  it('uses display columns for tab-indented list fences', () => {
    const content = [
      '-\t```text',
      '  | Command | Result |',
      '  | --- | --- |',
      '  | `x|y` | Passed |',
    ].join('\n')

    expect(normalizeMarkdownContent(content)).toContain('  | `x\\|y` | Passed |')
  })

  it('stops a table before a parenthesized ordered-list item', () => {
    const content = [
      'Command | Result',
      '--- | ---',
      '`ok|v` | Passed',
      '1) `x|y` | text',
    ].join('\n')

    expect(normalizeMarkdownContent(content)).toContain('1) `x|y` | text')
  })

  it('does not treat ten-digit markers as list-nested fences', () => {
    const content = [
      '1234567890. ```text',
      '| Command | Result |',
      '| --- | --- |',
      '| `x|y` | Passed |',
    ].join('\n')

    expect(normalizeMarkdownContent(content)).toContain('| `x\\|y` | Passed |')
  })

  it('preserves four-space-indented code lines', () => {
    const content = ['    | `a|b` |', '    | --- |', '    | `c|d` |'].join('\n')

    expect(normalizeMarkdownContent(content)).toEqual(content)
  })

  it('normalizes inline-code pipes in a table nested in a list', () => {
    render(
      <TooltipProvider>
        <ChatBubble
          msg={makeAgentMessage({
            iterations: [],
            finalText: [
              '- Command | Result',
              '  --- | ---',
              '  `x|y` | Passed',
            ].join('\n'),
            status: 'done',
          })}
        />
      </TooltipProvider>,
    )

    const cells = within(screen.getAllByRole('row')[1]).getAllByRole('cell')
    expect(cells).toHaveLength(2)
    expect(cells[0].textContent).toEqual('x|y')
  })

  it('stops a table before a block-level HTML line', () => {
    const htmlLine = '<div>| `a|b` |</div>'
    const content = ['A | B', '--- | ---', 'value | stable', htmlLine].join('\n')

    expect(normalizeMarkdownContent(content).split('\n').at(-1)).toEqual(htmlLine)
  })

  it('treats backslashes as literal inside code spans', () => {
    const content = [
      '| `a\\`b|c` | D |',
      '| --- | --- | --- |',
      '| `x|y` | stable | value |',
    ].join('\n')

    expect(normalizeMarkdownContent(content)).toContain('| `x\\|y` | stable | value |')
  })

  it('protects fenced code nested in blockquotes', () => {
    render(
      <TooltipProvider>
        <ChatBubble
          msg={makeAgentMessage({
            iterations: [],
            finalText: [
              '> ```text',
              '> | `a|b` |',
              '> ```',
              '',
              '| Command | Result |',
              '| --- | --- |',
              '| `check || true` | Passed |',
            ].join('\n'),
            status: 'done',
          })}
        />
      </TooltipProvider>,
    )

    expect(screen.getByText('| `a|b` |').textContent).toContain('| `a|b` |')
    expect(screen.getAllByRole('row')).toHaveLength(2)
  })

  it('protects tab-indented code blocks', () => {
    render(
      <TooltipProvider>
        <ChatBubble
          msg={makeAgentMessage({
            iterations: [],
            finalText: ['\t| `a|b` |', '\t--- | ---', '\t| `c|d` |'].join('\n'),
            status: 'done',
          })}
        />
      </TooltipProvider>,
    )

    expect(screen.queryAllByRole('row')).toHaveLength(0)
    expect(screen.getByText(/\| `c\|d` \|/).textContent).toContain('| `c|d` |')
  })

  it('stops a table before a following blockquote', () => {
    render(
      <TooltipProvider>
        <ChatBubble
          msg={makeAgentMessage({
            iterations: [],
            finalText: [
              '| Command | Result |',
              '| --- | --- |',
              '| `ok|v` | Passed |',
              '> `x|y` | text',
            ].join('\n'),
            status: 'done',
          })}
        />
      </TooltipProvider>,
    )

    expect(screen.getAllByRole('row')).toHaveLength(2)
    expect(screen.getByText('x|y').textContent).toEqual('x|y')
  })

  it('does not normalize tables with mismatched header columns', () => {
    const content = [
      '| A | B | C |',
      '| --- | --- |',
      '| `x|y` | z |',
    ].join('\n')

    expect(normalizeMarkdownContent(content)).toEqual(content)
  })

  it('does not enter an unmatched inline-code span', () => {
    const content = [
      '| Command | Result |',
      '| --- | --- |',
      '| `unclosed | Passed |',
    ].join('\n')

    expect(normalizeMarkdownContent(content)).toEqual(content)
  })

  it('preserves already escaped pipes inside inline code', () => {
    const content = ['| Command | Result |', '| --- | --- |', '| `a\\|b` | Passed |'].join('\n')

    expect(normalizeMarkdownContent(content)).toEqual(content)
  })

  it('copies the same complete multi-iteration content rendered in the chat', () => {
    const message = makeAgentMessage()

    expect(getCopyableMarkdown(message)).toBe(
      'First complete paragraph.\n\nSecond complete paragraph.',
    )
  })

  it('renders the copy action below the response in a left-aligned row', () => {
    const message = makeAgentMessage()

    render(
      <TooltipProvider>
        <ChatBubble msg={message} providerKey="openai" />
      </TooltipProvider>,
    )

    const response = screen.getByText('First complete paragraph.')
    const copyButton = screen.getByRole('button', {
      name: 'Copy response as Markdown',
    })

    expect(
      response.compareDocumentPosition(copyButton) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
  })

  it('extracts nested code-block text recursively', () => {
    const code = createElement(
      'code',
      null,
      'const ',
      createElement('span', null, 'value', createElement('strong', null, ' = 1')),
      42,
    )
    const pre = createElement('pre', null, code)

    expect(getCodeText(pre.props.children)).toBe('const value = 142')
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
