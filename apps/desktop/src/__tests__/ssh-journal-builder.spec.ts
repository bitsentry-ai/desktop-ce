import { describe, expect, it } from 'vitest'

import {
  buildSshJournalctlCommand,
  shellEscape,
} from '@bitsentry-ce/core/features/agent-runtime/shared/ssh-journal-query-builder'
import {
  resolveSshControlPath,
  sshJournalQueryTool,
} from '@bitsentry-ce/core/features/agent-runtime/capabilities/ssh-journal-query.capability'

describe('ssh journal command builder', () => {
  it('shell-escapes apostrophes safely', () => {
    expect(shellEscape("app's unit")).toBe(`'app'"'"'s unit'`)
  })

  it('never prompts and passes the ssh target and one escaped journalctl command after the -- separator', () => {
    const command = buildSshJournalctlCommand(
      {
        host: 'prod.example.com',
        username: 'ubuntu',
        port: 2222,
        since: '1 hour ago',
        until: 'now',
        cursor: 's=cursor-1',
        units: ['nginx.service', "worker's.service"],
        priorities: ['err', 'warning'],
        limit: 250,
        follow: true,
      },
      { controlPath: '/var/lib/bitsentry/ssh/c-%C' },
    )

    expect(command.args).toContain('BatchMode=yes')
    expect(command.args.slice(command.args.indexOf('--'))).toEqual([
      '--',
      'ubuntu@prod.example.com',
      `journalctl --no-pager --output json --since '1 hour ago' --until 'now' --after-cursor 's=cursor-1' --unit 'nginx.service' --unit 'worker'"'"'s.service' -p err,warning -n 250 -f`,
    ])
  })

  it('rejects usernames starting with a hyphen and excludes follow from the agent schema', () => {
    expect(() => buildSshJournalctlCommand({
      host: 'prod.example.com',
      username: '-oProxyCommand=evil',
      since: '1 hour ago',
    })).toThrow('Invalid SSH username')

    expect(
      sshJournalQueryTool.inputSchema.safeParse({
        host: 'prod.example.com',
        username: '-baduser',
        since: '1 hour ago',
      }).success,
    ).toBe(false)

    const parsed = sshJournalQueryTool.inputSchema.safeParse({
      host: 'prod.example.com',
      username: 'ubuntu',
      since: '1 hour ago',
      follow: true,
    })
    expect(parsed.success).toBe(true)
    const parsedData = parsed.success ? parsed.data : {}
    expect('follow' in parsedData).toBe(false)
  })

  it.skipIf(process.platform === 'win32')(
    'keeps resolved SSH ControlPath strictly within the 103-byte Unix sun_path limit including OpenSSH temp suffix',
    () => {
      const longBaseDir = '/Users/engineer/Library/Application Support/BitSentry Desktop Community Edition/profile-data'
      const controlPath = resolveSshControlPath(
        { host: 'prod.example.com', username: 'ubuntu', port: 2222 },
        longBaseDir,
      )
      expect(controlPath).toBeDefined()
      expect(Buffer.byteLength(controlPath ?? '', 'utf8') + 17).toBeLessThanOrEqual(103)
    },
  )
})
