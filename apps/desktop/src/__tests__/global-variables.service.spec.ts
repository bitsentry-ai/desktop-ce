import type { DbRow } from '@bitsentry-ce/core/features/desktop/desktop-database-client'
import { describe, expect, it, vi } from 'vitest'
import { DesktopGlobalVariablesService } from '@bitsentry-ce/core/features/runbooks'

describe('DesktopGlobalVariablesService', () => {
  it('masks secure globals in renderer DTOs but still resolves them for execution', async () => {
    const row = {
      id: 'global-1',
      key: 'POSTHOG_API_KEY',
      value: 'stored-posthog-key',
      valueRef: null,
      description: 'PostHog API key',
      secure: true,
      createdAt: '2026-05-20T00:00:00.000Z',
      updatedAt: '2026-05-20T00:00:00.000Z',
    }

    const db = {
      globalVariable: {
        findMany: vi.fn(() => Promise.resolve([row])),
        findUnique: vi.fn(({ where }: { where: { key?: string } }) => {
          if (where.key === 'POSTHOG_API_KEY') {
            return Promise.resolve(row)
          }

          return Promise.resolve(null)
        }),
      },
    }

    const service = new DesktopGlobalVariablesService(db as never)

    await expect(service.list()).resolves.toMatchObject([
      {
        key: 'POSTHOG_API_KEY',
        secure: true,
      },
    ])
    await expect(service.getByKey('POSTHOG_API_KEY')).resolves.toMatchObject({
      key: 'POSTHOG_API_KEY',
      secure: true,
    })
    await expect(service.loadResolvedGlobals()).resolves.toMatchObject({
      values: {
        POSTHOG_API_KEY: 'stored-posthog-key',
      },
      definitions: [
        {
          key: 'POSTHOG_API_KEY',
          secure: true,
          description: 'PostHog API key',
        },
      ],
    })
  })

  it('seals a secret variable and refuses an empty one', async () => {
    const rows: DbRow[] = []
    const db = {
      secretVault: {
        sealPayload: async (_id: string, value: string) => `keyring:v1:${Buffer.from(value).toString('base64')}`,
        openPayload: async (_id: string, value: string) => Buffer.from(value.slice('keyring:v1:'.length), 'base64').toString(),
      },
      globalVariable: {
        findMany: async () => rows,
        findUnique: async ({ where }: { where: { id?: string; key?: string } }) =>
          rows.find((row) => row.id === where.id || row.key === where.key) ?? null,
        create: async ({ data }: { data: DbRow }) => { rows.push(data); return data },
        update: async ({ data }: { data: DbRow }) => Object.assign(rows[0], data),
      },
    }
    const service = new DesktopGlobalVariablesService(db as never)

    await expect(service.create({ key: 'API_TOKEN', value: '  ', secure: true })).rejects.toThrow('needs a value')
    const { id } = await service.create({ key: 'API_TOKEN', value: 'fake-secret-1', secure: true })
    await service.update(id, { description: 'For the API' })

    expect(JSON.stringify(rows)).not.toContain('fake-secret-1')
    expect((await service.loadResolvedGlobals()).values).toEqual({ API_TOKEN: 'fake-secret-1' })
  })
})
