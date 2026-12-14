import { describe, expect, it } from 'vitest'

import {
  buildSshJournalctlCommand,
  classifySshError,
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

  it('builds an allowlisted ssh journalctl command with escaped arguments, keepalive, multiplexing, and -- target separator', () => {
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

    expect(command.args).toEqual([
      '-o',
      'ConnectTimeout=10',
      '-o',
      'BatchMode=yes',
      '-o',
      'ServerAliveInterval=5',
      '-o',
      'ServerAliveCountMax=2',
      '-o',
      'ControlMaster=auto',
      '-o',
      'ControlPath=/var/lib/bitsentry/ssh/c-%C',
      '-o',
      'ControlPersist=60',
      '-p',
      '2222',
      '--',
      'ubuntu@prod.example.com',
      `journalctl --no-pager --output json --since '1 hour ago' --until 'now' --after-cursor 's=cursor-1' --unit 'nginx.service' --unit 'worker'"'"'s.service' -p err,warning -n 250 -f`,
    ])
    expect(command.display).toContain('ssh ubuntu@prod.example.com')
    expect(command.display).toContain('--output json')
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

  it('classifies common ssh failures into actionable messages', () => {
    expect(classifySshError('Permission denied (publickey).')).toEqual({
      message: 'Permission denied. Check SSH key access or user permissions.',
      level: 'error',
    })

    expect(
      classifySshError(
        'You are currently not seeing messages from other users and the system.',
      ),
    ).toEqual({
      message: 'Limited journal access: some system logs are hidden. User needs adm or systemd-journal group for full access.',
      level: 'warning',
    })
  })
})
