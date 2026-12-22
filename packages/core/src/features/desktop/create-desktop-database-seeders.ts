export type DesktopDatabaseSeedClient = {
  $executeRaw(statement: string, ...parameters: string[]): Promise<number>
}

export type DesktopDatabaseSeedingOptions = {
  defaultLlmProvider: string
  logger?: {
    info(message: string, ...args: unknown[]): void
    error(message: string, ...args: unknown[]): void
  }
}

const SEED_DEFAULT_SETTING_SQL = `
  INSERT INTO "Setting" ("key", "value", "type", "createdAt", "updatedAt")
  VALUES (?, ?, 'string', ?, ?)
  ON CONFLICT ("key") DO NOTHING
`

export function createDesktopDatabaseSeeders(options: DesktopDatabaseSeedingOptions){
  const logger = options.logger ?? console

  async function seedDefaults(client: DesktopDatabaseSeedClient): Promise<void> {
    try {
      const now = new Date().toISOString()
      await client.$executeRaw(SEED_DEFAULT_SETTING_SQL, 'llm.provider', options.defaultLlmProvider, now, now)
      logger.info('[database] Default seed data ensured')
    } catch (error) {
      logger.error('[database] Failed to seed defaults:', error)
      throw error
    }
  }

  return {
    seedDefaults,
  }
}
