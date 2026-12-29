import { readFile, rename, rm } from 'node:fs/promises'
import path from 'node:path'
import type { DbClient } from '@bitsentry-ce/core/features/desktop/desktop-database-client'
import { isRecord } from '@bitsentry-ce/core/shared/values'
import { writePrivateJsonFile } from './write-private-json-file.js'

const STORED_NAMES = [
  ['pluginActionId', 'connectorActionId'], ['pluginInput', 'connectorInput'], ['pluginAuth', 'connectorAuth'], ['pluginId', 'connectorId'],
  ['"type":"plugin"', '"type":"connector"'], ['\\"type\\":\\"plugin\\"', '\\"type\\":\\"connector\\"'],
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
        await client.$executeRawUnsafe(`UPDATE "${table}" SET "${column}" = ${renamed} WHERE instr("${column}", 'plugin') > 0`)
      }
    }
  })
}

async function readLogins(file: string, key: string): Promise<object | null> {
  let raw: string
  try {
    raw = await readFile(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  const store: unknown = JSON.parse(raw)
  if (!isRecord(store) || !isRecord(store[key])) throw new Error(`The saved connection logins in ${file} are damaged. Nothing was changed.`)
  return store[key]
}

/** Moves the saved logins to the new file. The records keep their encryption, so they need no key here. */
export async function renamePluginCredentials(userDataPath: string): Promise<void> {
  const from = path.join(userDataPath, 'auth', 'plugins.json')
  const to = path.join(userDataPath, 'auth', 'connectors.json')
  const logins = await readLogins(from, 'plugins')
  if (logins === null) return
  await writePrivateJsonFile(to, { version: 1, connectors: { ...logins, ...await readLogins(to, 'connectors') } }, rename)
  await rm(from)
}
