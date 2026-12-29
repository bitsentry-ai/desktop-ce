import type { DbClient } from '@bitsentry-ce/core/features/desktop/desktop-database-client'

const STORED_NAMES = [
  ['pluginActionId', 'connectorActionId'], ['pluginInput', 'connectorInput'], ['pluginAuth', 'connectorAuth'], ['pluginId', 'connectorId'],
  ['PluginAuth', 'ConnectorAuth'], ['"plugin"', '"connector"'], ['\\"plugin\\"', '\\"connector\\"'],
] as const

async function names(client: DbClient, sql: string): Promise<string[]> {
  return (await client.$queryRawUnsafe<{ name: string }>(sql)).map(({ name }) => name)
}

/** Moves a database from before plugins and integrations were called connectors to the new names. Running it again changes nothing. */
export async function renamePluginData(client: DbClient): Promise<void> {
  await client.$transaction(async () => {
    const tables = await names(client, `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`)
    if (tables.includes('IntegrationConnection')) {
      const guards = await client.$queryRawUnsafe<{ type: string; name: string }>(`SELECT type, name FROM sqlite_master WHERE type IN ('index','trigger') AND name LIKE 'Integration%'`)
      for (const { type, name } of guards) await client.$executeRawUnsafe(`DROP ${type} "${name}"`)
      for (const table of ['Connection', 'Operation', 'Delivery']) await client.$executeRawUnsafe(`ALTER TABLE "Integration${table}" RENAME TO "Connector${table}"`)
      for (const table of ['Connection', 'Operation']) await client.$executeRawUnsafe(`ALTER TABLE "Connector${table}" RENAME COLUMN "pluginId" TO "connectorId"`)
      await client.$executeRawUnsafe('ALTER TABLE "ConnectorOperation" RENAME COLUMN "pluginVersion" TO "connectorVersion"')
    }
    if (tables.includes('RunbookAction')) await client.$executeRawUnsafe(`UPDATE "RunbookAction" SET "type" = 'connector' WHERE "type" = 'plugin'`)
    for (const table of tables.filter((name) => !/^(Integration|Connector|CustomerReport)/.test(name))) {
      for (const column of await names(client, `SELECT name FROM pragma_table_info('${table}') WHERE type = 'TEXT'`)) {
        const renamed = STORED_NAMES.reduce((text, [from, to]) => `replace(${text}, '${from}', '${to}')`, `"${column}"`)
        await client.$executeRawUnsafe(`UPDATE "${table}" SET "${column}" = ${renamed} WHERE instr(lower("${column}"), 'plugin') > 0`)
      }
    }
  })
}
