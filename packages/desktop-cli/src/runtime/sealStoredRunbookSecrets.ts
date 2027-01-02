import type { DbClient } from '@bitsentry-ce/core/features/desktop/desktop-database-client'
import {
  buildDerivedSecureValues,
  MIN_REDACTED_LENGTH,
  sealLogin,
  sealLoginsIn,
  sealSecret,
  secretParts,
  SecureRedactor,
  withoutLogins,
  type RunbookSecretVault,
} from '@bitsentry-ce/core/features/runbooks'
import { safeJsonParse } from '@bitsentry-ce/core/shared/values'

/** Text that an older version could have copied a step login into. */
const HISTORY_TABLES = [
  'InvestigationSession', 'InvestigationTraceEntry', 'InvestigationToolRun', 'InvestigationReport',
  'IncidentThread', 'IncidentMessage', 'AgentQueuedMessage',
]
const NEWER_VERSION =
  'This BitSentry profile was updated by a newer version. Nothing was changed. Install the latest BitSentry to open it.'

async function textColumns(client: DbClient, table: string): Promise<string[]> {
  const columns = await client.$queryRaw<{ name: string }>(`SELECT "name" FROM pragma_table_info(?) WHERE "type" = 'TEXT' AND "name" NOT LIKE '%id'`, table)
  return columns.map(({ name }) => name)
}

/** Changes a text column of the rows that match. A backup can be older than the column. */
async function rewriteText(
  client: DbClient,
  { table, column, where, needles = [] }: { table: string; column: string; where: string; needles?: string[] },
  rewrite: (text: string) => Promise<string | undefined> | string | undefined,
): Promise<void> {
  if (!(await textColumns(client, table)).includes(column)) return
  const rows = await client.$queryRaw<{ id: number; text: string }>(`SELECT rowid AS "id", "${column}" AS "text" FROM "${table}" WHERE ${where}`, ...needles)
  for (const row of rows) {
    const text = await rewrite(row.text)
    if (text !== row.text) await client.$executeRaw(`UPDATE "${table}" SET "${column}" = ? WHERE rowid = ?`, text ?? null, row.id)
  }
}

/** Seals every secret where it is used, and returns the logins that the history can have a copy of. */
async function sealSecrets(client: DbClient, vault: RunbookSecretVault): Promise<Set<string>> {
  const secrets = new Set<string>()
  const collect = async (_id: string, value: string) => {
    for (const part of secretParts(value)) if (part.length >= MIN_REDACTED_LENGTH) secrets.add(part)
    return value
  }
  const loginVault = { sealPayload: async (id: string, value: string) => vault.sealPayload(id, await collect(id, value)) }
  // A proposal is compared with its runbook, so the same login must get the same sealed text in both.
  const sealed = new Map<string, string | undefined>()
  await rewriteText(client, { table: 'RunbookAction', column: 'url', where: `"type" = 'connector' AND "url" IS NOT NULL` }, async (login) => {
    if (!sealed.has(login)) sealed.set(login, await sealLogin(loginVault, login))
    return sealed.get(login)
  })
  await rewriteText(client, { table: 'GlobalVariable', column: 'value', where: `"secure" = 1 AND trim("value") <> ''` },
    (value) => sealSecret(vault, value))

  // An old revision, a proposal, a run or a message can hold a login that its step no longer has.
  const withLogin = (table: string, column: string) => ({ table, column, where: `instr("${column}", 'connectorAuth') > 0` })
  const seal = (json: string) => sealLoginsIn(loginVault, json, sealed)
  await rewriteText(client, withLogin('RunbookVersion', 'actionsJson'), seal)
  await rewriteText(client, withLogin('RunbookAuthoringProposal', 'proposalJson'), seal)
  const removed = new Set<string>()
  for (const table of HISTORY_TABLES) {
    for (const column of await textColumns(client, table)) {
      await rewriteText(client, withLogin(table, column), (json) => withoutLogins(json, removed))
    }
  }
  for (const login of removed) await sealLogin({ sealPayload: collect }, login)
  return secrets
}

async function redactHistory(client: DbClient, secrets: Set<string>): Promise<void> {
  if (secrets.size === 0) return
  const inJson = (text: string) => JSON.stringify(text).slice(1, -1)
  // A message can hold a tool result that holds a runbook that holds a login, and each of them is JSON text in the next.
  const forms = [...secrets].map((value) => {
    const written = [value, ...buildDerivedSecureValues(value)]
    return { key: 'login', derivedValues: [...new Set([...written, ...written.map(inJson)])] }
  })
  const redactor = new SecureRedactor(forms)
  const needles = [JSON.stringify([...new Set(forms.flatMap((form) => [...form.derivedValues, ...form.derivedValues.map(inJson)]))])]
  for (const table of HISTORY_TABLES) {
    for (const column of await textColumns(client, table)) {
      const where = `EXISTS (SELECT 1 FROM json_each(?) WHERE instr("${table}"."${column}", "value") > 0)`
      await rewriteText(client, { table, column, where, needles }, (text) => {
        const parsed = safeJsonParse<unknown>(text, null)
        if (typeof parsed !== 'object' || parsed === null) return redactor.redactString(text)
        return JSON.stringify(redactor.redact(parsed))
      })
    }
  }
}

/** Every older version adds one of these two settings when it starts, so this stops it before it can read sealed logins as text. */
async function refuseOlderVersions(client: DbClient): Promise<void> {
  await client.$executeRawUnsafe(`DELETE FROM "Setting" WHERE "key" = 'session.lockState'`)
  await client.$executeRawUnsafe(`
    CREATE TRIGGER IF NOT EXISTS "refuse_older_versions" BEFORE INSERT ON "Setting"
    WHEN NEW."key" = 'session.lockState'
      OR (NEW."key" = 'llm.provider' AND EXISTS (SELECT 1 FROM "Setting" WHERE "key" = 'llm.provider'))
    BEGIN SELECT RAISE(ABORT, '${NEWER_VERSION}'); END
  `)
  await client.$executeRawUnsafe(`INSERT OR IGNORE INTO "_MigrationLedger" ("version", "name") VALUES (22, 'seal_runbook_secrets')`)
}

/**
 * Seals the runbook logins and secret variables of a database from before they were sealed, and takes the logins out of
 * its history. The saved run list copies that history, so it is removed and the next start builds it again. All of it is one transaction: a crash leaves the old data, and running it again changes nothing more.
 */
export async function sealStoredRunbookSecrets(client: DbClient, vault: RunbookSecretVault): Promise<void> {
  await client.$transaction(async () => {
    await redactHistory(client, await sealSecrets(client, vault))
    if ((await textColumns(client, 'LegacyImportLedger')).length > 0) await client.$executeRawUnsafe(`DELETE FROM "LegacyImportLedger" WHERE "key" LIKE 'run-list%'`)
    if ((await textColumns(client, '_MigrationLedger')).length > 0) await refuseOlderVersions(client)
  })
}

/** Rewrites the database file, because deleted and changed text stays in its free pages and in the write-ahead log. */
export async function eraseFreePages(client: DbClient): Promise<void> {
  await client.$executeRawUnsafe('VACUUM')
  const [result] = await client.$queryRawUnsafe<{ busy: number }>('PRAGMA wal_checkpoint(TRUNCATE)')
  if (result.busy === 1) throw new Error('Another process is using the database')
}
