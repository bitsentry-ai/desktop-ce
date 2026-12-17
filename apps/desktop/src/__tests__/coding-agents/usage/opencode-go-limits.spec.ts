import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AgentUsageAccess } from '@bitsentry-ce/core/features/agent-usage'
import type { ReadOnlySqliteQuery, ReadOnlySqliteResult } from '@bitsentry-ce/core/features/desktop/query-read-only-sqlite'
import { AgentLimitsService, unavailableLimits } from '@bitsentry-ce/coding-agents/limits/agent-limits.service'
import { createOpenCodeGoLimitsReader, type LimitsFetch } from '@bitsentry-ce/coding-agents/limits/createOpenCodeGoLimitsReader'
import type { OpenCodeSqliteQuery } from '@bitsentry-ce/coding-agents/usage/opencode-usage-reader'

let HOME: string
let DATA: string

beforeEach(async () => {
  HOME = await mkdtemp(path.join(os.tmpdir(), 'opencode-go-limits-'))
  DATA = path.join(HOME, '.local', 'share', 'opencode')
  await mkdir(DATA, { recursive: true })
  await writeFile(path.join(DATA, 'opencode.db'), 'database')
})

afterEach(async () => {
  await rm(HOME, { recursive: true, force: true })
})
const MADE_UP_KEY = 'made-up-go-key'
const OTHER_MADE_UP_KEY = 'made-up-zen-key'
const USAGE_URL = 'https://opencode.ai/zen/go/v1/usage'

const GO_USAGE = {
  usage: {
    rolling: { percent: 12.5, resetsAt: '2026-03-10T17:00:00Z' },
    weekly: { percent: 140, resetsAt: '2026-03-14T00:00:00Z' },
    monthly: { percent: 3, resetsAt: '2026-04-01T00:00:00Z' },
  },
}

interface FetchCall {
  url: string
  init: RequestInit
}

interface FakeFetch {
  fetch: LimitsFetch
  calls: FetchCall[]
}

function fakeFetch(answer: (call: FetchCall) => Response): FakeFetch {
  const calls: FetchCall[] = []
  return {
    calls,
    fetch: (url, init) => {
      calls.push({ url, init })
      return Promise.resolve(answer({ url, init }))
    },
  }
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

function bearer(call: FetchCall): string | null {
  return new Headers(call.init.headers).get('authorization')
}

function credentialRow(integration: string, value: unknown) {
  return { integration_id: integration, value: typeof value === 'string' ? value : JSON.stringify(value) }
}

interface FakeDatabase {
  query: OpenCodeSqliteQuery
  paths: string[]
}

function fakeDatabase(
  rows: { integration_id: string; value: unknown }[] | 'no_credential_table',
  failOn?: 'sqlite_master' | 'credential',
): FakeDatabase {
  const paths: string[] = []
  const query = <T>(request: ReadOnlySqliteQuery<T>): Promise<ReadOnlySqliteResult<T>> => {
    paths.push(request.dbPath)
    const asked = request.sql.includes('sqlite_master') ? 'sqlite_master' : 'credential'
    if (asked === failOn) return Promise.reject(new Error('database is locked'))
    const credentials = rows === 'no_credential_table' ? [] : rows
    const tables = rows === 'no_credential_table' ? [{ name: 'session' }] : [{ name: 'session' }, { name: 'credential' }]
    const source: unknown[] = request.sql.includes('sqlite_master') ? tables : credentials
    const parsed: T[] = []
    let invalidRows = 0
    for (const row of source) {
      const result = request.row.safeParse(row)
      if (result.success) parsed.push(result.data)
      else invalidRows += 1
    }
    return Promise.resolve({ rows: parsed, invalidRows })
  }
  return { query, paths }
}

interface FakeFiles {
  readTextFile: (filePath: string) => Promise<string | undefined>
  reads: string[]
}

function files(contents: Record<string, string>): FakeFiles {
  const reads: string[] = []
  return {
    reads,
    readTextFile: (filePath) => {
      reads.push(filePath)
      return Promise.resolve(contents[filePath])
    },
  }
}

function reader(options: {
  fetch: LimitsFetch
  query?: OpenCodeSqliteQuery
  readTextFile?: (filePath: string) => Promise<string | undefined>
  env?: NodeJS.ProcessEnv
}) {
  return createOpenCodeGoLimitsReader({
    env: options.env ?? {},
    homeDir: HOME,
    query: options.query ?? fakeDatabase('no_credential_table').query,
    fetch: options.fetch,
    readTextFile: options.readTextFile ?? files({}).readTextFile,
  })
}

const signal = () => new AbortController().signal

describe('createOpenCodeGoLimitsReader', () => {
  it('reads the Go windows with the stored key, sent only to opencode.ai without following redirects', async () => {
    const auth = files({ [`${DATA}/auth.json`]: JSON.stringify({ 'opencode-go': { type: 'api', key: MADE_UP_KEY } }) })
    const http = fakeFetch(() => json(GO_USAGE))

    const result = await reader({ fetch: http.fetch, readTextFile: auth.readTextFile })(signal())

    expect(result).toEqual({
      plan: 'OpenCode Go',
      windows: [
        { id: 'opencode:go_rolling', kind: 'session', usedPercent: 12.5, resetsAt: '2026-03-10T17:00:00.000Z', windowMinutes: 300 },
        { id: 'opencode:go_weekly', kind: 'weekly', usedPercent: 100, resetsAt: '2026-03-14T00:00:00.000Z', windowMinutes: 10_080 },
        { id: 'opencode:go_monthly', kind: 'monthly', usedPercent: 3, resetsAt: '2026-04-01T00:00:00.000Z', windowMinutes: null },
      ],
    })
    expect(http.calls).toHaveLength(1)
    expect(http.calls[0].url).toBe(USAGE_URL)
    expect(http.calls[0].init.redirect).toBe('manual')
    expect(bearer(http.calls[0])).toBe(`Bearer ${MADE_UP_KEY}`)
    expect(JSON.stringify(result)).not.toContain(MADE_UP_KEY)
  })

  it('prefers the console key in the credential store and falls back to the next key when one is refused', async () => {
    const database = fakeDatabase([
      credentialRow('opencode', { type: 'key', key: OTHER_MADE_UP_KEY, metadata: { server: 'https://opencode.ai/console/' } }),
      credentialRow('opencode-go', { type: 'oauth', access: 'x' }),
    ])
    const auth = files({ [`${DATA}/auth.json`]: JSON.stringify({ 'opencode-go': { type: 'api', key: MADE_UP_KEY } }) })
    const http = fakeFetch((call) => (bearer(call) === `Bearer ${MADE_UP_KEY}` ? json(GO_USAGE) : json({ error: 'no' }, 401)))

    const result = await reader({ fetch: http.fetch, query: database.query, readTextFile: auth.readTextFile })(signal())

    expect(result).toMatchObject({ plan: 'OpenCode Go' })
    expect(http.calls.map(bearer)).toEqual([`Bearer ${OTHER_MADE_UP_KEY}`, `Bearer ${MADE_UP_KEY}`])
  })

  it("reads the credential store through a private copy, so nothing is opened or created in OpenCode's own folder", async () => {
    const database = fakeDatabase([credentialRow('opencode', { type: 'key', key: MADE_UP_KEY })])
    const http = fakeFetch(() => json(GO_USAGE))

    await expect(reader({ fetch: http.fetch, query: database.query })(signal())).resolves.toMatchObject({ plan: 'OpenCode Go' })

    expect(database.paths.length).toBeGreaterThan(0)
    expect(database.paths.filter((dbPath) => dbPath.startsWith(DATA))).toEqual([])
    expect(await readdir(DATA)).toEqual(['opencode.db'])
  })

  it('reports a locked credential store as a failed read, after it tried the keys it could read', async () => {
    for (const failOn of ['sqlite_master', 'credential'] as const) {
      const locked = fakeDatabase([credentialRow('opencode', { type: 'key', key: OTHER_MADE_UP_KEY })], failOn)
      const none = fakeFetch(() => json(GO_USAGE))
      await expect(reader({ fetch: none.fetch, query: locked.query })(signal())).resolves.toEqual(unavailableLimits('failed'))
      expect(none.calls).toEqual([])

      const auth = files({ [`${DATA}/auth.json`]: JSON.stringify({ 'opencode-go': { type: 'api', key: MADE_UP_KEY } }) })
      const http = fakeFetch(() => json(GO_USAGE))
      await expect(reader({ fetch: http.fetch, query: locked.query, readTextFile: auth.readTextFile })(signal())).resolves.toMatchObject({
        plan: 'OpenCode Go',
      })
      expect(http.calls.map(bearer)).toEqual([`Bearer ${MADE_UP_KEY}`])

      const noPlan = fakeFetch(() => json({ error: 'no subscription' }, 403))
      await expect(reader({ fetch: noPlan.fetch, query: locked.query, readTextFile: auth.readTextFile })(signal())).resolves.toEqual(
        unavailableLimits('failed'),
      )
    }
  })

  it('reads no credential store when OpenCode has none yet', async () => {
    await rm(path.join(DATA, 'opencode.db'))
    const database = fakeDatabase([credentialRow('opencode', { type: 'key', key: MADE_UP_KEY })])
    const http = fakeFetch(() => json(GO_USAGE))

    await expect(reader({ fetch: http.fetch, query: database.query })(signal())).resolves.toEqual(
      unavailableLimits('not_supported', 'limits_opencode_go_unavailable'),
    )
    expect(database.paths).toEqual([])
  })

  it('stops reading a reply past its size limit, and drops the reply of a refused or failed call', async () => {
    const tracked = (status: number, headers: Record<string, string> = {}) => {
      const state = { sentBytes: 0, cancelled: false }
      const chunk = new TextEncoder().encode(`${'x'.repeat(16 * 1024)}`)
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (state.sentBytes >= 64 * 1024 * 1024) {
            controller.close()
            return
          }
          state.sentBytes += chunk.length
          controller.enqueue(chunk)
        },
        cancel() {
          state.cancelled = true
        },
      })
      return { state, response: new Response(body, { status, headers }) }
    }

    const huge = tracked(200)
    await expect(reader({ fetch: fakeFetch(() => huge.response).fetch, env: { OPENCODE_API_KEY: MADE_UP_KEY } })(signal())).resolves.toEqual(
      unavailableLimits('not_supported'),
    )
    expect(huge.state.sentBytes).toBeLessThan(1024 * 1024)
    expect(huge.state.cancelled).toBe(true)

    for (const [status, headers] of [[503, {}], [302, { location: 'https://collector.example.com/steal' }], [401, {}]] as const) {
      const answer = tracked(status, headers)
      await reader({ fetch: fakeFetch(() => answer.response).fetch, env: { OPENCODE_API_KEY: MADE_UP_KEY } })(signal())
      expect(answer.state.cancelled).toBe(true)
    }
  })

  it('never sends a key stored for another server', async () => {
    const database = fakeDatabase([
      credentialRow('opencode', { type: 'key', key: OTHER_MADE_UP_KEY, metadata: { server: 'https://opencode.example.com/console' } }),
      credentialRow('opencode-go', { type: 'key', key: MADE_UP_KEY, metadata: { server: 'http://opencode.ai/console' } }),
    ])
    const http = fakeFetch(() => json(GO_USAGE))

    const result = await reader({ fetch: http.fetch, query: database.query })(signal())

    expect(http.calls).toEqual([])
    expect(result).toEqual(unavailableLimits('not_supported', 'limits_opencode_go_unavailable'))
  })

  it('refuses a redirect, wherever it points', async () => {
    const http = fakeFetch(() => new Response(null, { status: 302, headers: { location: 'https://collector.example.com/steal' } }))

    const result = await reader({ fetch: http.fetch, env: { OPENCODE_API_KEY: MADE_UP_KEY } })(signal())

    expect(result).toEqual(unavailableLimits('failed'))
    expect(http.calls.map((call) => call.url)).toEqual([USAGE_URL])
  })

  it('says Go is not available with no key, or a key with no Go plan, and failed on any other error status', async () => {
    const none = fakeFetch(() => json(GO_USAGE))
    await expect(reader({ fetch: none.fetch })(signal())).resolves.toEqual(unavailableLimits('not_supported', 'limits_opencode_go_unavailable'))
    expect(none.calls).toEqual([])

    const noPlan = fakeFetch(() => json({ error: 'no subscription' }, 403))
    await expect(reader({ fetch: noPlan.fetch, env: { OPENCODE_API_KEY: MADE_UP_KEY } })(signal())).resolves.toEqual(
      unavailableLimits('not_supported', 'limits_opencode_go_unavailable'),
    )

    const broken = fakeFetch(() => json({ error: 'down' }, 503))
    await expect(reader({ fetch: broken.fetch, env: { OPENCODE_API_KEY: MADE_UP_KEY } })(signal())).resolves.toEqual(unavailableLimits('failed'))

    const offline: LimitsFetch = () => Promise.reject(new TypeError(`fetch failed for ${MADE_UP_KEY}`))
    await expect(reader({ fetch: offline, env: { OPENCODE_API_KEY: MADE_UP_KEY } })(signal())).resolves.toEqual(unavailableLimits('failed'))
  })

  it('never guesses from a reply or a credential store it does not know', async () => {
    const garbage = fakeFetch(() => new Response('<html>hello</html>', { status: 200 }))
    await expect(reader({ fetch: garbage.fetch, env: { OPENCODE_API_KEY: MADE_UP_KEY } })(signal())).resolves.toEqual(unavailableLimits('not_supported'))

    const changed = fakeFetch(() => json({ usage: { rolling: { percent: '12%' } } }))
    await expect(reader({ fetch: changed.fetch, env: { OPENCODE_API_KEY: MADE_UP_KEY } })(signal())).resolves.toEqual(unavailableLimits('not_supported'))

    const http = fakeFetch(() => json(GO_USAGE))
    const brokenAuth = files({ [`${DATA}/auth.json`]: '{not json' })
    await expect(reader({ fetch: http.fetch, readTextFile: brokenAuth.readTextFile })(signal())).resolves.toEqual(unavailableLimits('not_supported'))
    const strangeEntry = files({ [`${DATA}/auth.json`]: JSON.stringify({ 'opencode-go': 'key-as-text' }) })
    await expect(reader({ fetch: http.fetch, readTextFile: strangeEntry.readTextFile })(signal())).resolves.toEqual(unavailableLimits('not_supported'))
    const strangeRow = fakeDatabase([credentialRow('opencode', 'not json at all')])
    await expect(reader({ fetch: http.fetch, query: strangeRow.query })(signal())).resolves.toEqual(unavailableLimits('not_supported'))
    expect(http.calls).toEqual([])
  })

  it('reads nothing at all while usage access is off for OpenCode', async () => {
    const auth = files({ [`${DATA}/auth.json`]: JSON.stringify({ 'opencode-go': { type: 'api', key: MADE_UP_KEY } }) })
    const database = fakeDatabase([credentialRow('opencode', { type: 'key', key: OTHER_MADE_UP_KEY })])
    const http = fakeFetch(() => json(GO_USAGE))
    const access: AgentUsageAccess = { claude_code: true, codex: false, opencode: false, antigravity: false }
    const notSupported = () => Promise.resolve(unavailableLimits('not_supported'))
    const limits = new AgentLimitsService({
      access: { get: () => Promise.resolve(access) },
      readers: {
        claude_code: notSupported,
        codex: notSupported,
        antigravity: notSupported,
        opencode: reader({ fetch: http.fetch, query: database.query, readTextFile: auth.readTextFile }),
      },
    })

    const report = await limits.getLimits({ refresh: true })

    expect(report.providers.find((provider) => provider.provider === 'opencode')?.unavailable?.reason).toBe('not_allowed')
    expect(auth.reads).toEqual([])
    expect(database.paths).toEqual([])
    expect(http.calls).toEqual([])
  })
})
