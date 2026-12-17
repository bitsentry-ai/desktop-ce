import { describe, expect, it } from 'vitest'
import { dedupeAgentUsageRecords, type AgentUsageRecord } from '@bitsentry-ce/core/features/agent-usage'
import { parseClaudeCodeUsageLine, claudeCodeUsageReader } from '@bitsentry-ce/coding-agents/usage/claude-code-usage-reader'
import { codexUsageReader, createCodexUsageParser } from '@bitsentry-ce/coding-agents/usage/codex-usage-reader'
import {
  openCodeRecordFromRow,
  readOpenCodeDatabase,
  type OpenCodeSqliteQuery,
} from '@bitsentry-ce/coding-agents/usage/opencode-usage-reader'

function claudeLine(overrides: { id?: string; requestId?: string; model?: string; usage?: object; type?: string } = {}): string {
  return JSON.stringify({
    type: overrides.type ?? 'assistant',
    sessionId: 'claude-session',
    requestId: overrides.requestId ?? 'req_1',
    timestamp: '2026-03-10T15:00:00.000Z',
    message: {
      id: overrides.id ?? 'msg_1',
      model: overrides.model ?? 'claude-sonnet-4-5-20250929',
      usage: overrides.usage ?? {
        input_tokens: 10,
        cache_creation_input_tokens: 200,
        cache_read_input_tokens: 3_000,
        output_tokens: 50,
        cache_creation: { ephemeral_1h_input_tokens: 40, ephemeral_5m_input_tokens: 160 },
      },
    },
  })
}

function parseAll(parse: (line: string) => AgentUsageRecord[] | null, lines: string[]) {
  const records: AgentUsageRecord[] = []
  let skipped = 0
  for (const line of lines) {
    const parsed = parse(line)
    if (parsed === null) skipped += 1
    else records.push(...parsed)
  }
  return { records, skipped }
}

describe('Claude Code usage reader', () => {
  it('reads tokens of an assistant message, with the one hour part of cache writes', () => {
    expect(parseClaudeCodeUsageLine(claudeLine())).toEqual([
      {
        provider: 'claude_code',
        timestampMs: Date.parse('2026-03-10T15:00:00.000Z'),
        model: 'claude-sonnet-4-5-20250929',
        sessionId: 'claude-session',
        dedupeKey: 'claude_code:msg_1:req_1',
        reportedCostUsd: null,
        uncachedInput: 10,
        cachedInput: 3_000,
        cacheWrite: 200,
        cacheWrite1h: 40,
        output: 50,
      },
    ])
  })

  it('counts a message once when Claude Code writes it per content block', () => {
    const { records } = parseAll(parseClaudeCodeUsageLine, [claudeLine(), claudeLine(), claudeLine({ id: 'msg_2' })])

    expect(dedupeAgentUsageRecords(records)).toHaveLength(2)
  })

  it('skips synthetic messages and other entry types without counting them as broken', () => {
    expect(parseClaudeCodeUsageLine(claudeLine({ model: '<synthetic>' }))).toEqual([])
    expect(parseClaudeCodeUsageLine(claudeLine({ type: 'user' }))).toEqual([])
  })

  it('counts a broken line as skipped instead of guessing', () => {
    const { records, skipped } = parseAll(parseClaudeCodeUsageLine, [
      '{"type":"assistant", "message":',
      claudeLine({ usage: { input_tokens: -1, output_tokens: 5 } }),
      claudeLine(),
    ])

    expect(skipped).toBe(2)
    expect(records).toHaveLength(1)
  })

  it('bills an advisor call on its own model', () => {
    const line = claudeLine({
      usage: {
        input_tokens: 10,
        output_tokens: 5,
        iterations: [{ type: 'advisor_message', model: 'claude-opus-4-1', input_tokens: 100, output_tokens: 20 }],
      },
    })

    expect(parseClaudeCodeUsageLine(line)?.map((record) => [record.model, record.dedupeKey, record.output])).toEqual([
      ['claude-sonnet-4-5-20250929', 'claude_code:msg_1:req_1', 5],
      ['claude-opus-4-1', 'claude_code:msg_1:req_1:advisor:0', 20],
    ])
  })

  it('reads CLAUDE_CONFIG_DIR instead of the home folder when it is set', () => {
    expect(claudeCodeUsageReader.roots({ CLAUDE_CONFIG_DIR: '/custom/claude' }, '/home/user')).toEqual(['/custom/claude/projects'])
    expect(claudeCodeUsageReader.roots({}, '/home/user')).toEqual([
      '/home/user/.claude/projects',
      '/home/user/.config/claude/projects',
    ])
  })
})

const codexMeta = JSON.stringify({ type: 'session_meta', payload: { id: 'codex-session' } })
const codexTurn = (model: string): string => JSON.stringify({ type: 'turn_context', payload: { model } })

function codexCount(total: [number, number, number] | null, last: [number, number, number], timestamp = '2026-03-10T15:00:00.000Z'): string {
  const usage = ([input, cached, output]: [number, number, number]) => ({
    input_tokens: input,
    cached_input_tokens: cached,
    output_tokens: output,
    reasoning_output_tokens: 0,
    total_tokens: input + output,
  })
  return JSON.stringify({
    timestamp,
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: { total_token_usage: total === null ? null : usage(total), last_token_usage: usage(last) },
    },
  })
}

function codexLedger(responseId: string, input: number, cached: number, output: number, timestamp = '2026-03-10T15:00:00.000Z'): string {
  return JSON.stringify({
    timestamp,
    type: 'token_usage_record',
    payload: {
      response_id: responseId,
      model: 'gpt-5.2-codex',
      usage: { input_tokens: input, cached_input_tokens: cached, cache_write_input_tokens: 0, output_tokens: output, reasoning_output_tokens: 0 },
    },
  })
}

function parseCodex(lines: string[]) {
  const parser = createCodexUsageParser()
  return parseAll((line) => parser.parseLine(line), lines)
}

describe('Codex usage reader', () => {
  it('bills each response from the request ledger and ignores the token_count that repeats it', () => {
    const { records } = parseCodex([
      codexMeta,
      codexTurn('gpt-5.2-codex'),
      codexLedger('resp_1', 1_000, 800, 50),
      codexCount([1_000, 800, 50], [1_000, 800, 50]),
    ])

    expect(records).toEqual([
      expect.objectContaining({
        sessionId: 'codex-session',
        model: 'gpt-5.2-codex',
        dedupeKey: 'codex:response:resp_1',
        uncachedInput: 200,
        cachedInput: 800,
        output: 50,
      }),
    ])
  })

  it('bills the last usage of older token_count events, including after the counters reset', () => {
    const { records } = parseCodex([
      codexMeta,
      codexTurn('gpt-5-codex'),
      codexCount([100, 0, 10], [100, 0, 10], '2026-03-10T15:00:00.000Z'),
      codexCount([300, 50, 30], [200, 50, 20], '2026-03-10T15:00:05.000Z'),
      codexCount([40, 0, 4], [40, 0, 4], '2026-03-10T15:00:09.000Z'),
    ])

    expect(records.map((record) => record.uncachedInput + record.cachedInput)).toEqual([100, 200, 40])
  })

  it('does not bill the first event again when it is replayed in the same millisecond as a later one', () => {
    const { records } = parseCodex([
      codexMeta,
      codexTurn('gpt-5-codex'),
      codexCount([100, 0, 10], [100, 0, 10], '2026-03-10T15:00:00.000Z'),
      codexCount([300, 0, 30], [200, 0, 20], '2026-03-10T15:00:00.000Z'),
      codexCount([100, 0, 10], [100, 0, 10], '2026-03-10T15:00:00.000Z'),
      codexCount([300, 0, 30], [200, 0, 20], '2026-03-10T15:00:00.000Z'),
    ])

    expect(records.map((record) => record.uncachedInput)).toEqual([100, 200])
  })

  it('counts a token_count once when a resumed or forked rollout repeats it', () => {
    const original = parseCodex([codexMeta, codexTurn('gpt-5-codex'), codexCount([100, 0, 10], [100, 0, 10])])
    const resumedCopy = parseCodex([codexMeta, codexTurn('gpt-5-codex'), codexCount([100, 0, 10], [100, 0, 10])])
    const fork = parseCodex([
      JSON.stringify({ timestamp: '2026-03-10T16:00:00.000Z', type: 'session_meta', payload: { id: 'forked-session', forked_from_id: 'codex-session' } }),
      codexTurn('gpt-5-codex'),
      codexCount([100, 0, 10], [100, 0, 10], '2026-03-10T16:00:00.010Z'),
      codexCount([150, 0, 15], [50, 0, 5], '2026-03-10T16:05:00.000Z'),
    ])

    expect(dedupeAgentUsageRecords([...original.records, ...resumedCopy.records, ...fork.records])).toHaveLength(2)
  })

  it('keeps two sessions apart even when their counters match', () => {
    const older = parseCodex([codexMeta, codexTurn('gpt-5-codex'), codexCount([100, 0, 10], [100, 0, 10], '2026-01-10T15:00:00.000Z')])
    const today = parseCodex([
      JSON.stringify({ type: 'session_meta', payload: { id: 'session-b' } }),
      codexTurn('gpt-5-codex'),
      codexCount([100, 0, 10], [100, 0, 10], '2026-03-10T15:00:00.000Z'),
    ])

    const records = dedupeAgentUsageRecords([...older.records, ...today.records])

    expect(records.map((record) => [record.sessionId, new Date(record.timestampMs).toISOString()])).toEqual([
      ['codex-session', '2026-01-10T15:00:00.000Z'],
      ['session-b', '2026-03-10T15:00:00.000Z'],
    ])
  })

  it('does not bill a token_count again when its total did not move', () => {
    const { records, skipped } = parseCodex([
      codexMeta,
      codexTurn('gpt-5-codex'),
      codexCount([100, 0, 10], [100, 0, 10]),
      codexCount([100, 0, 10], [60, 0, 6], '2026-03-10T15:00:05.000Z'),
      codexCount([100, 0, 10], [100, 0, 10]),
    ])

    expect(records).toHaveLength(1)
    expect(skipped).toBe(0)
  })

  it('does not bill history a forked rollout copied, even when the parent rollout is gone', () => {
    const { records, skipped } = parseCodex([
      JSON.stringify({ timestamp: '2026-03-10T16:00:00.000Z', type: 'session_meta', payload: { id: 'child', source: { subagent: { thread_spawn: { parent_thread_id: 'parent' } } } } }),
      codexTurn('gpt-5-codex'),
      codexCount([100, 0, 10], [100, 0, 10], '2026-03-10T16:00:00.010Z'),
      codexCount([300, 0, 30], [200, 0, 20], '2026-03-10T16:00:00.030Z'),
      codexCount([350, 0, 35], [50, 0, 5], '2026-03-10T16:00:10.000Z'),
    ])

    expect(records.map((record) => [record.sessionId, record.uncachedInput, record.output])).toEqual([['child', 50, 5]])
    expect(skipped).toBe(0)
  })

  it('does not bill request ledger entries a forked rollout copied', () => {
    const { records } = parseCodex([
      JSON.stringify({ timestamp: '2026-03-10T16:00:00.000Z', type: 'session_meta', payload: { id: 'child', forked_from_id: 'parent' } }),
      codexTurn('gpt-5.2-codex'),
      codexLedger('resp_parent', 1_000, 0, 50, '2026-03-10T16:00:00.010Z'),
      codexLedger('resp_child', 200, 0, 20, '2026-03-10T16:00:10.000Z'),
    ])

    expect(records.map((record) => record.dedupeKey)).toEqual(['codex:response:resp_child'])
  })

  it('moves the counter baseline on ledger turns, so a later token_count repeating them is not billed', () => {
    const { records } = parseCodex([
      codexMeta,
      codexTurn('gpt-5-codex'),
      codexCount([100, 0, 10], [100, 0, 10], '2026-03-10T15:00:00.000Z'),
      codexTurn('gpt-5-codex'),
      codexLedger('resp_1', 500, 0, 50, '2026-03-10T15:01:00.000Z'),
      codexCount([600, 0, 60], [500, 0, 50], '2026-03-10T15:01:00.000Z'),
      codexTurn('gpt-5-codex'),
      codexCount([600, 0, 60], [500, 0, 50], '2026-03-10T15:02:00.000Z'),
    ])

    expect(records.map((record) => record.uncachedInput)).toEqual([100, 500])
  })

  it('does not bill a lower total replayed in the same millisecond as the baseline', () => {
    const { records } = parseCodex([
      codexMeta,
      codexTurn('gpt-5-codex'),
      codexCount([100, 0, 10], [100, 0, 10], '2026-03-10T15:00:00.000Z'),
      codexCount([300, 0, 30], [200, 0, 20], '2026-03-10T15:00:05.000Z'),
      codexCount([200, 0, 20], [100, 0, 10], '2026-03-10T15:00:05.000Z'),
    ])

    expect(records.map((record) => record.uncachedInput)).toEqual([100, 200])
  })

  it('bills the first real event after a fork burst even when its counts match the last copied one', () => {
    const { records } = parseCodex([
      JSON.stringify({ timestamp: '2026-03-10T16:00:00.000Z', type: 'session_meta', payload: { id: 'child', forked_from_id: 'parent' } }),
      codexTurn('gpt-5-codex'),
      codexCount(null, [100, 0, 10], '2026-03-10T16:00:00.010Z'),
      codexCount(null, [100, 0, 10], '2026-03-10T16:00:10.000Z'),
    ])

    expect(records.map((record) => [record.sessionId, record.uncachedInput])).toEqual([['child', 100]])
  })

  it('ignores a token_count that comes before the first model is known, without calling it unreadable', () => {
    const { records, skipped } = parseCodex([codexMeta, codexCount([100, 0, 10], [100, 0, 10])])

    expect(records).toEqual([])
    expect(skipped).toBe(0)
  })

  it('counts impossible counters as skipped', () => {
    const { records, skipped } = parseCodex([codexMeta, codexTurn('gpt-5-codex'), codexCount([10, 50, 1], [10, 50, 1])])

    expect(records).toEqual([])
    expect(skipped).toBe(1)
  })

  it('reads CODEX_HOME sessions and archived sessions', () => {
    expect(codexUsageReader.roots({ CODEX_HOME: '/codex' }, '/home/user')).toEqual(['/codex/sessions', '/codex/archived_sessions'])
  })
})

function openCodeRow(overrides: Partial<Parameters<typeof openCodeRecordFromRow>[0]> = {}): Parameters<typeof openCodeRecordFromRow>[0] {
  return {
    id: 'msg_1',
    session_id: 'ses_1',
    created: 1_000,
    data_created: Date.parse('2026-03-10T15:00:00.000Z'),
    tokens: JSON.stringify({ input: 100, output: 20, reasoning: 5, cache: { read: 400, write: 30 } }),
    cost: 0.002,
    model_id: 'kimi-k2',
    provider_id: 'opencode-go',
    model_model_id: null,
    legacy_model_id: null,
    legacy_provider_id: null,
    seq: null,
    ...overrides,
  }
}

const COLUMNS = [
  { table_name: 'session_message', column_name: 'data' },
  { table_name: 'session_message', column_name: 'session_id' },
  { table_name: 'session_message', column_name: 'type' },
  { table_name: 'message', column_name: 'data' },
  { table_name: 'message', column_name: 'session_id' },
]

describe('OpenCode usage reader', () => {
  it('maps a message, billing reasoning as output and keeping the recorded cost', () => {
    expect(openCodeRecordFromRow(openCodeRow())).toMatchObject({
      provider: 'opencode',
      model: 'opencode-go/kimi-k2',
      sessionId: 'ses_1',
      reportedCostUsd: 0.002,
      priceKeys: ['opencode_go/kimi-k2'],
      uncachedInput: 100,
      cachedInput: 400,
      cacheWrite: 30,
      output: 25,
    })
  })

  it('treats a zero cost as free only for OpenCode free models', () => {
    expect(openCodeRecordFromRow(openCodeRow({ cost: 0, provider_id: 'opencode', model_id: 'grok-code-free' }))?.reportedCostUsd).toBe(0)
    expect(openCodeRecordFromRow(openCodeRow({ cost: 0, provider_id: 'anthropic', model_id: 'claude-sonnet-4-5' }))?.reportedCostUsd).toBeNull()
  })

  it('ignores messages with no tokens and skips broken ones', () => {
    expect(openCodeRecordFromRow(openCodeRow({ tokens: null }))).toBeUndefined()
    expect(openCodeRecordFromRow(openCodeRow({ tokens: JSON.stringify({ input: 0, output: 0 }) }))).toBeUndefined()
    expect(openCodeRecordFromRow(openCodeRow({ tokens: '{"input": -4}' }))).toBeNull()
  })

  it('reads both message tables and dedupes the legacy copy of a message', async () => {
    const legacyCopy = openCodeRow({ model_id: null, provider_id: null, legacy_model_id: 'kimi-k2', legacy_provider_id: null })
    const queried: string[] = []
    const query: OpenCodeSqliteQuery = async (request) => {
      queried.push(request.sql)
      let rows: object[] = [request.sql.includes('FROM session_message') ? openCodeRow() : legacyCopy]
      if (queried.length === 1) rows = COLUMNS
      return { rows: rows.map((row) => request.row.parse(row)), invalidRows: queried.length === 3 ? 1 : 0 }
    }

    const scan = await readOpenCodeDatabase('/data/opencode.db', query, 0)

    expect(queried[1]).toContain("type IN ('assistant', 'compaction')")
    expect(queried[2]).toContain("json_extract(data, '$.role') = 'assistant'")
    expect(scan.skippedRecords).toBe(1)
    expect(dedupeAgentUsageRecords(scan.records)).toHaveLength(1)
  })

  it('reads the model from model.modelID and keeps a provider the model id already names', () => {
    expect(openCodeRecordFromRow(openCodeRow({ model_id: null, model_model_id: 'glm-5.3-flash' }))).toMatchObject({
      model: 'opencode-go/glm-5.3-flash',
      dedupeKey: 'opencode:msg_1',
    })
    expect(openCodeRecordFromRow(openCodeRow({ model_id: 'anthropic/claude-sonnet-4-5', provider_id: 'openrouter' }))).toMatchObject({
      model: 'anthropic/claude-sonnet-4-5',
      priceKeys: [],
    })
  })

  it('counts a message a fork copied once, and reads only messages inside the time limit', async () => {
    const created = Date.parse('2026-03-10T15:00:00.000Z')
    const original = openCodeRow({ id: 'msg_1', session_id: 'ses_parent', seq: 1, data_created: created })
    const copy = openCodeRow({ id: 'msg_copy', session_id: 'ses_fork', seq: 1, data_created: created })
    const own = openCodeRow({ id: 'msg_own', session_id: 'ses_fork', seq: 2, data_created: created + 2 * 3_600_000 })
    const requests: { sql: string; parameters: unknown[] }[] = []
    const query: OpenCodeSqliteQuery = async (request) => {
      requests.push({ sql: request.sql, parameters: request.parameters ?? [] })
      let rows: object[] = []
      if (request.sql.includes('pragma_table_info')) {
        rows = [
          ...['data', 'session_id', 'type', 'seq', 'time_created'].map((column_name) => ({ table_name: 'session_message', column_name })),
          ...['fork_session_id', 'fork_boundary', 'time_created'].map((column_name) => ({ table_name: 'session_v2', column_name })),
        ]
      } else if (request.sql.includes('fork_boundary')) {
        rows = [{ id: 'ses_fork', parent: 'ses_parent', created: created + 3_600_000, last_copied_seq: 1 }]
      } else if (request.sql.includes('FROM session_message')) {
        rows = [original, copy, own]
      }
      return { rows: rows.map((row) => request.row.parse(row)), invalidRows: 0 }
    }

    const scan = await readOpenCodeDatabase('/data/opencode.db', query, created - 1_000)
    const counted = dedupeAgentUsageRecords(scan.records)

    expect(counted.map((record) => record.dedupeKey).sort()).toEqual(['opencode:msg_1', 'opencode:msg_own'])
    const messages = requests.find((request) => request.sql.includes("type IN ('assistant', 'compaction')"))
    expect(messages?.sql).toContain('time_created >= ?')
    expect(messages?.parameters).toEqual([created - 1_000])
  })
})
