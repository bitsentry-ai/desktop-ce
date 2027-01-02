import { readFile, rename, rm } from 'fs/promises'
import { writePrivateJsonFile } from './write-private-json-file.js'
import { acquireOwnerLock } from './acquireOwnerLock.js'
import { keychainConnectorCredentialCipher } from './keychainConnectorCredentialCipher.js'
import path from 'path'
import { createRequire } from 'node:module'

import type {
  DesktopConnectorStoredAuthRecord,
  DesktopConnectorStoredAuthStore,
  DesktopConnectorStoredAuthValue,
} from '@bitsentry-ce/core/features/connectors'
import { isRecord } from '@bitsentry-ce/core/shared/values'

import { getRuntimeUserDataPath } from './runtime-paths'

type ConnectorAuthRecord = {
  values?: DesktopConnectorStoredAuthRecord
  encryptedValues?: string
  updatedAt: string
}

type ConnectorCredentialsFile = {
  version: 1
  connectors: Record<string, ConnectorAuthRecord>
}

const STORE_VERSION = 1 as const
const UNUSED_RECORD_MIN_AGE_MS = 60 * 60 * 1000

export interface ConnectorCredentialCipher {
  format?: 'keyring-v1'
  encrypt(value: string, recordId?: string): string
  decrypt(value: string, recordId?: string): string
}

export function electronConnectorCredentialCipher(): ConnectorCredentialCipher {
  const unavailable = () =>
    new Error(
      'Secure connector credential storage is unavailable. Open the Desktop app and retry through its local execution host, or configure a secure credential provider.',
    )
  try {
    const runtimeRequire = createRequire(typeof __filename === 'string' ? __filename : import.meta.url)
    const { safeStorage: storage } = runtimeRequire('electron') as typeof import('electron')
    if (
      !storage?.isEncryptionAvailable() ||
      (process.platform === 'linux' &&
        storage.getSelectedStorageBackend?.() === 'basic_text')
    )
      throw unavailable()
    return {
      encrypt: (value) => storage.encryptString(value).toString('base64'),
      decrypt: (value) => storage.decryptString(Buffer.from(value, 'base64')),
    }
  } catch {
    throw unavailable()
  }
}

function emptyStore(): ConnectorCredentialsFile {
  return {
    version: STORE_VERSION,
    connectors: {},
  }
}

function resolveStorePath(userDataPath?: string): string {
  const root = userDataPath ?? getRuntimeUserDataPath()
  return path.join(root, 'auth', 'connectors.json')
}

function cloneStoredAuthValue(
  value: DesktopConnectorStoredAuthValue,
): DesktopConnectorStoredAuthValue | undefined {
  if (typeof value === 'string') {
    if (value.trim().length === 0) {
      return undefined
    }

    return value
  }

  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      return undefined
    }

    return value
  }

  if (typeof value === 'boolean' || value === null) {
    return value
  }

  try {
    return JSON.parse(JSON.stringify(value)) as DesktopConnectorStoredAuthValue
  } catch {
    return undefined
  }
}

function normalizeStoredAuthRecord(
  values: DesktopConnectorStoredAuthRecord,
): DesktopConnectorStoredAuthRecord {
  const normalized: DesktopConnectorStoredAuthRecord = Object.create(
    null,
  ) as DesktopConnectorStoredAuthRecord

  for (const [key, value] of Object.entries(values)) {
    const normalizedKey = key.trim()
    if (normalizedKey.length === 0) {
      continue
    }

    const normalizedValue = cloneStoredAuthValue(value)
    if (normalizedValue === undefined) {
      continue
    }

    normalized[normalizedKey] = normalizedValue
  }

  return normalized
}

const UNREADABLE_STORE_MESSAGE =
  'The connector credential store could not be read because it is corrupt, unsupported, or inaccessible. Nothing was changed; fix or restore auth/connectors.json and retry.'

/** Logins saved before plugins were called connectors. The first save writes them to the new file and deletes this one. */
function oldStorePath(storePath: string): string {
  return path.join(path.dirname(storePath), 'plugins.json')
}

async function readStoreFile(file: string): Promise<string | null> {
  try {
    return await readFile(file, 'utf-8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw new Error(UNREADABLE_STORE_MESSAGE, { cause: error })
  }
}

/**
 * Only a missing file is an empty store. Any other failure must stop the caller: writing on top of an
 * unreadable file would erase every other connector's credentials.
 */
async function readStore(storePath: string): Promise<ConnectorCredentialsFile> {
  const raw = await readStoreFile(storePath) ?? await readStoreFile(oldStorePath(storePath))
  if (raw === null) return emptyStore()

  // A parse error would quote part of the file, which holds credentials, so report a fixed message.
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error(UNREADABLE_STORE_MESSAGE)
  }
  const connectors = isRecord(parsed) && parsed.version === STORE_VERSION ? parsed.connectors ?? parsed.plugins : undefined
  if (!isRecord(connectors)) throw new Error(UNREADABLE_STORE_MESSAGE)
  for (const record of Object.values(connectors)) {
    if (!isRecord(record) || typeof record.updatedAt !== 'string') {
      throw new Error(UNREADABLE_STORE_MESSAGE)
    }
    const plaintext = record.values !== undefined
    const encrypted =
      typeof record.encryptedValues === 'string' &&
      record.encryptedValues.length > 0
    if (plaintext === encrypted || (plaintext && !isRecord(record.values))) {
      throw new Error(UNREADABLE_STORE_MESSAGE)
    }
  }
  return {
    version: STORE_VERSION,
    connectors: connectors as Record<string, ConnectorAuthRecord>,
  }
}

export class LocalConnectorCredentialsStore implements DesktopConnectorStoredAuthStore {
  private readonly storePath: string
  private readonly renameFile: typeof rename
  private queue: Promise<unknown> = Promise.resolve()

  constructor(
    userDataPath?: string,
    private readonly cipherFactory: () => ConnectorCredentialCipher = () =>
      keychainConnectorCredentialCipher(
        userDataPath ?? getRuntimeUserDataPath(),
        electronConnectorCredentialCipher,
      ),
    renameFile: typeof rename = rename,
  ) {
    this.storePath = resolveStorePath(userDataPath)
    this.renameFile = renameFile
  }

  private serial<T>(operation: () => Promise<T>): Promise<T> {
    const locked = async () => {
      const release = await acquireOwnerLock(`${this.storePath}.lock`, 5000).catch((error: unknown) => {
        throw new Error('Could not acquire the credential-store lock. Check directory access; existing data was preserved.', { cause: error })
      })
      if (release === null) {
        throw new Error('Credential storage is locked by another process. Close other Desktop/CLI processes and retry. If it stays locked, verify all processes using this profile have stopped before removing auth/connectors.json.lock. No data was changed.')
      }
      try {
        return await operation()
      } finally {
        await release()
      }
    }
    const result = this.queue.then(locked, locked)
    this.queue = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }

  private async save(store: ConnectorCredentialsFile): Promise<void> {
    await writePrivateJsonFile(this.storePath, store, this.renameFile)
    await rm(oldStorePath(this.storePath), { force: true })
  }

  private decode(
    record: ConnectorAuthRecord,
    cipher: ConnectorCredentialCipher,
    id: string,
  ): DesktopConnectorStoredAuthRecord {
    try {
      if (record.encryptedValues === undefined) throw new Error('Missing values')
      const raw: unknown = JSON.parse(
        cipher.decrypt(record.encryptedValues, id),
      )
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw))
        throw new Error('Invalid values')
      return normalizeStoredAuthRecord(raw as DesktopConnectorStoredAuthRecord)
    } catch {
      throw new Error(
        'Connector credentials could not be decrypted. Unlock the system credential store or restore access to the original device key. No data was changed.',
      )
    }
  }

  private encrypt(
    values: DesktopConnectorStoredAuthRecord,
    cipher: ConnectorCredentialCipher,
    id: string,
  ): ConnectorAuthRecord {
    const serialized = JSON.stringify(values)
    const encryptedValues = cipher.encrypt(serialized, id)
    if (cipher.decrypt(encryptedValues, id) !== serialized)
      throw new Error(
        'Credential encryption verification failed; no data was changed.',
      )
    return { encryptedValues, updatedAt: new Date().toISOString() }
  }

  private recordNeedsMigration(
    record: ConnectorAuthRecord,
    cipher: ConnectorCredentialCipher,
  ): boolean {
    return (
      record.values !== undefined ||
      (cipher.format === 'keyring-v1' &&
        !record.encryptedValues?.startsWith('keyring:v1:'))
    )
  }

  private migrate(
    store: ConnectorCredentialsFile,
    cipher: ConnectorCredentialCipher,
    verifyExisting = true,
  ): boolean {
    const records = Object.values(store.connectors)
    if (
      !verifyExisting &&
      !records.some((r) => this.recordNeedsMigration(r, cipher))
    )
      return false
    const values = new Map<string, DesktopConnectorStoredAuthRecord>()
    for (const [id, record] of Object.entries(store.connectors)) {
      let value: DesktopConnectorStoredAuthRecord
      if (record.values === undefined) {
        value = this.decode(record, cipher, id)
      } else {
        value = normalizeStoredAuthRecord(record.values)
      }
      values.set(id, value)
    }
    let changed = false
    for (const [id, value] of values) {
      if (!this.recordNeedsMigration(store.connectors[id], cipher)) continue
      store.connectors[id] = this.encrypt(value, cipher, id)
      changed = true
    }
    return changed
  }

  /** Hold the credential file lock across the one-time SQLite cutover. */
  migrateConnectorRecords(consume: (records: Record<string, DesktopConnectorStoredAuthRecord>, cipher: {
    seal(id: string, value: string): string;
    saveAuth(id: string, values: DesktopConnectorStoredAuthRecord): void;
    flush(): Promise<void>;
  }) => Promise<void>): Promise<void> {
    return this.serial(async () => {
      const store = await readStore(this.storePath)
      if (!['bitsentry.integration-connections.v1', 'bitsentry.integration-resources.v1', 'bitsentry.integration-operations.v1'].some(key => Object.hasOwn(store.connectors, key))) return
      const cipher = this.cipherFactory()
      this.migrate(store, cipher)
      const keys = ['bitsentry.integration-connections.v1', 'bitsentry.integration-resources.v1', 'bitsentry.integration-operations.v1', 'bitsentry.integration-sqlite-cutover.v1']
      const records: Record<string, DesktopConnectorStoredAuthRecord> = {}
      for (const key of keys) records[key] = store.connectors[key] ? this.decode(store.connectors[key], cipher, key) : {}
      await consume(records, {
        seal: (id, value) => {
          const encrypted = cipher.encrypt(value, `database:${id}`)
          if (cipher.decrypt(encrypted, `database:${id}`) !== value) throw new Error('Payload encryption verification failed')
          return encrypted
        },
        saveAuth: (id, values) => { store.connectors[id] = this.encrypt(values, cipher, id) },
        flush: () => this.save(store),
      })
      // Originals remain encrypted for backup verification; no legacy record is cleared here.
      store.connectors['bitsentry.integration-sqlite-cutover.v1'] = this.encrypt({ completed: 'true' }, cipher, 'bitsentry.integration-sqlite-cutover.v1')
      await this.save(store)
    })
  }

  /** Encrypt host database payloads using the same profile key and lock. */
  sealPayload(recordId: string, value: string): Promise<string> {
    return this.serial(async () => {
      const store = await readStore(this.storePath)
      const cipher = this.cipherFactory()
      if (this.migrate(store, cipher)) await this.save(store)
      const encrypted = cipher.encrypt(value, `database:${recordId}`)
      if (cipher.decrypt(encrypted, `database:${recordId}`) !== value) throw new Error('Payload encryption verification failed')
      return encrypted
    })
  }

  openPayload(recordId: string, value: string): Promise<string> {
    return this.serial(async () => this.cipherFactory().decrypt(value, `database:${recordId}`))
  }

  async get(connectorId: string): Promise<DesktopConnectorStoredAuthRecord> {
    return (await this.getMany([connectorId])).get(connectorId) ?? {}
  }

  getMany(
    connectorIds: readonly string[],
  ): Promise<Map<string, DesktopConnectorStoredAuthRecord>> {
    if (connectorIds.length === 0) return Promise.resolve(new Map())
    return this.serial(async () => {
      const store = await readStore(this.storePath)
      const present = [...new Set(connectorIds)].filter((id) => Object.hasOwn(store.connectors, id))
      const results = new Map<string, DesktopConnectorStoredAuthRecord>()
      if (present.length === 0) return results
      const cipher = this.cipherFactory()
      if (this.migrate(store, cipher, false)) await this.save(store)
      for (const id of present) results.set(id, this.decode(store.connectors[id], cipher, id))
      return results
    })
  }

  set(
    connectorId: string,
    values: DesktopConnectorStoredAuthRecord,
  ): Promise<DesktopConnectorStoredAuthRecord> {
    return this.serial(async () => {
      const normalized = normalizeStoredAuthRecord(values)
      const store = await readStore(this.storePath)
      const cipher = this.cipherFactory()
      this.migrate(store, cipher)
      if (Object.keys(normalized).length === 0) {
        Reflect.deleteProperty(store.connectors, connectorId)
      } else {
        Object.defineProperty(store.connectors, connectorId, {
          value: this.encrypt(normalized, cipher, connectorId),
          enumerable: true,
          writable: true,
          configurable: true,
        })
      }
      await this.save(store)
      return { ...normalized }
    })
  }

  /**
   * Deletes the records with this prefix that nothing uses. Recent records stay, because another process saves a
   * credential before it saves the row that uses it.
   */
  deleteUnused(prefix: string, findUsed: () => Promise<Set<string>>): Promise<void> {
    return this.serial(async () => {
      const store = await readStore(this.storePath)
      const newest = Date.now() - UNUSED_RECORD_MIN_AGE_MS
      const candidates = Object.entries(store.connectors).filter(([id, record]) => id.startsWith(prefix) && Date.parse(record.updatedAt) < newest)
      if (candidates.length === 0) return
      const used = await findUsed()
      const unused = new Set(candidates.map(([id]) => id).filter((id) => !used.has(id)))
      if (unused.size === 0) return
      store.connectors = Object.fromEntries(Object.entries(store.connectors).filter(([id]) => !unused.has(id)))
      await this.save(store)
    })
  }

  clearByPrefix(prefix: string): Promise<void> {
    if (prefix.length === 0) {
      return Promise.reject(new Error('Credential prefix must not be empty.'))
    }
    return this.serial(async () => {
      const store = await readStore(this.storePath)
      const matchingKeys = Object.keys(store.connectors).filter((id) => id.startsWith(prefix))
      if (matchingKeys.length === 0) return
      const cipher = this.cipherFactory()
      this.migrate(store, cipher)
      for (const key of matchingKeys) {
        Reflect.deleteProperty(store.connectors, key)
      }
      await this.save(store)
    })
  }

  clear(connectorId: string): Promise<void> {
    return this.serial(async () => {
      const store = await readStore(this.storePath)
      if (!Object.hasOwn(store.connectors, connectorId)) return
      const cipher = this.cipherFactory()
      this.migrate(store, cipher)
      Reflect.deleteProperty(store.connectors, connectorId)
      await this.save(store)
    })
  }
}
