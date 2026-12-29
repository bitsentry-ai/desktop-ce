import type { DbClient } from '@bitsentry-ce/core/features/desktop/desktop-database-client'

const STORED_JSON = [
  ...['Id', 'ActionId', 'Input', 'InputTemplate', 'Auth', 'Version'].map((field) => [`"plugin${field}":`, `"connector${field}":`]),
  ['"hasPluginAuth":', '"hasConnectorAuth":'], ['"type":"plugin"', '"type":"connector"'], ['"actionType":"plugin"', '"actionType":"connector"'],
]
/** Coding agents store a tool name with our MCP server's name before it. */
const TOOLS = ['', 'mcp__bitsentry__', 'bitsentry:', 'bitsentry.', 'bitsentry_'].flatMap((server) => [
  ['list_plugins', 'list_connectors'], ['list_integration_connections', 'list_connections'],
  ['read_integration', 'read_connector'], ['propose_integration_write', 'propose_connector_write'],
].map(([from, to]) => [`${server}${from}`, `${server}${to}`]))
const TOOL_NAMES = TOOLS.map(([from, to]) => [`"${from}"`, `"${to}"`])
const PLUGIN_COUNT = '$.summary.actionTypeCounts.plugin'
const escaped = (text: string) => text.replaceAll('"', '\\"')
/** A tool call can hold JSON inside a JSON string. Elsewhere such a string can be a command that a person wrote, so it stays as it is. */
const CHAT_JSON = [...STORED_JSON, ...TOOL_NAMES].flatMap(([from, to]) => [[from, to], [escaped(from), escaped(to)]])

async function names(client: DbClient, sql: string): Promise<string[]> {
  return (await client.$queryRawUnsafe<{ name: string }>(sql)).map(({ name }) => name)
}

async function renameInvestigationData(client: DbClient, tables: string[]): Promise<void> {
  if (tables.includes('InvestigationToolRun')) {
    for (const [from, to] of TOOLS) await client.$executeRawUnsafe(`UPDATE "InvestigationToolRun" SET "toolName" = '${to}' WHERE "toolName" = '${from}'`)
  }
  if (tables.includes('InvestigationSession')) {
    await client.$executeRawUnsafe(`
      UPDATE "InvestigationSession" SET "runbookContextJson" = json_remove(json_set("runbookContextJson",
        '$.summary.actionTypeCounts.connector', json_extract("runbookContextJson", '${PLUGIN_COUNT}')), '${PLUGIN_COUNT}')
      WHERE CASE WHEN json_valid("runbookContextJson") THEN json_extract("runbookContextJson", '${PLUGIN_COUNT}') IS NOT NULL END
    `)
  }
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
    await renameInvestigationData(client, tables)
    for (const table of tables.filter((name) => !/^(Integration|Connector|CustomerReport)/.test(name))) {
      for (const column of await names(client, `SELECT name FROM pragma_table_info('${table}') WHERE type = 'TEXT' AND (name LIKE '%Json' OR name = 'content' OR ('${table}' = 'ErrorSource' AND name = 'additionalMetadata'))`)) {
        const renamed = (table === 'IncidentMessage' ? CHAT_JSON : STORED_JSON).reduce((text, [from, to]) => `replace(${text}, '${from}', '${to}')`, `"${column}"`)
        await client.$executeRawUnsafe(`UPDATE "${table}" SET "${column}" = ${renamed} WHERE "${column}" <> ${renamed}`)
      }
    }
  })
}
