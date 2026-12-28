import type { DbClient } from '@bitsentry-ce/core/features/desktop/desktop-database-client'

/** Removes the data source tokens and OAuth client secrets that older versions kept as text. A copy can be older than a column. */
export async function clearStoredSourceSecrets(client: DbClient): Promise<void> {
  const rows = await client.$queryRaw<{ name: string }>(`SELECT "name" FROM pragma_table_info('ErrorSource')`)
  const columns = new Set(rows.map(({ name }) => name))
  for (const column of ['accessTokenRef', 'refreshTokenRef']) {
    if (columns.has(column)) await client.$executeRaw(`UPDATE "ErrorSource" SET "${column}" = NULL WHERE "${column}" IS NOT NULL`)
  }
  if (!columns.has('configuration')) return
  await client.$executeRaw(`
    UPDATE "ErrorSource" SET "configuration" = json_remove("configuration", '$.oauthClientSecret')
    WHERE json_valid("configuration") AND json_type("configuration", '$.oauthClientSecret') IS NOT NULL
  `)
}
