import { readFile, rename } from 'fs/promises'
import { writePrivateJsonFile } from './write-private-json-file.js'
import { acquireOwnerLock } from './acquireOwnerLock.js'
import { keychainPluginCredentialCipher } from './keychainPluginCredentialCipher.js'
import path from 'path'
import { createRequire } from 'node:module'

import type {
  DesktopPluginStoredAuthRecord,
  DesktopPluginStoredAuthStore,
  DesktopPluginStoredAuthValue,
} from '@bitsentry-ce/core/features/plugins'
import { isRecord } from '@bitsentry-ce/core/shared/values'

import { getRuntimeUserDataPath } from './runtime-paths'

type PluginAuthRecord = {
  values?: DesktopPluginStoredAuthRecord
  encryptedValues?: string
  updatedAt: string
}

type PluginCredentialsFile = {
  version: 1
  plugins: Record<string, PluginAuthRecord>
}

const STORE_VERSION = 1 as const
const UNUSED_RECORD_MIN_AGE_MS = 60 * 60 * 1000

export interface PluginCredentialCipher {
  format?: 'keyring-v1'
  encrypt(value: string, recordId?: string): string
  decrypt(value: string, recordId?: string): string
}

export function electronPluginCredentialCipher(): PluginCredentialCipher {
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

function emptyStore(): PluginCredentialsFile {
  return {
    version: STORE_VERSION,
    plugins: {},
  }
}

function resolveStorePath(userDataPath?: string): string {
  const root = userDataPath ?? getRuntimeUserDataPath()
  return path.join(root, 'auth', 'plugins.json')
}

function cloneStoredAuthValue(
  value: DesktopPluginStoredAuthValue,
): DesktopPluginStoredAuthValue | undefined {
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
    return JSON.parse(JSON.stringify(value)) as DesktopPluginStoredAuthValue
  } catch {
    return undefined
  }
}

function normalizeStoredAuthRecord(
  values: DesktopPluginStoredAuthRecord,
): DesktopPluginStoredAuthRecord {
  const normalized: DesktopPluginStoredAuthRecord = Object.create(
    null,
  ) as DesktopPluginStoredAuthRecord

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
  'The connector credential store could not be read because it is corrupt, unsupported, or inaccessible. Nothing was changed; fix or restore auth/plugins.json and retry.'

/**
 * Only a missing file is an empty store. Any other failure must stop the caller: writing on top of an
 * unreadable file would erase every other plugin's credentials.
 */
async function readStore(storePath: string): Promise<PluginCredentialsFile> {
  let raw: string
  try {
    raw = await readFile(storePath, 'utf-8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptyStore()
    throw new Error(UNREADABLE_STORE_MESSAGE, { cause: error })
  }

  // A parse error would quote part of the file, which holds credentials, so report a fixed message.
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error(UNREADABLE_STORE_MESSAGE)
  }
  if (
    !isRecord(parsed) ||
    parsed.version !== STORE_VERSION ||
    !isRecord(parsed.plugins)
  ) {
    throw new Error(UNREADABLE_STORE_MESSAGE)
  }
  for (const record of Object.values(parsed.plugins)) {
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
    plugins: parsed.plugins as Record<string, PluginAuthRecord>,
  }
}

export class LocalPluginCredentialsStore implements DesktopPluginStoredAuthStore {
  private readonly storePath: string
  private readonly renameFile: typeof rename
  private queue: Promise<unknown> = Promise.resolve()

  constructor(
    userDataPath?: string,
    private readonly cipherFactory: () => PluginCredentialCipher = () =>
      keychainPluginCredentialCipher(
        userDataPath ?? getRuntimeUserDataPath(),
        electronPluginCredentialCipher,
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
        throw new Error('Credential storage is locked by another process. Close other Desktop/CLI processes and retry. If it stays locked, verify all processes using this profile have stopped before removing auth/plugins.json.lock. No data was changed.')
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

  private decode(
    record: PluginAuthRecord,
    cipher: PluginCredentialCipher,
    id: string,
  ): DesktopPluginStoredAuthRecord {
    try {
      if (record.encryptedValues === undefined) throw new Error('Missing values')
      const raw: unknown = JSON.parse(
        cipher.decrypt(record.encryptedValues, id),
      )
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw))
        throw new Error('Invalid values')
      return normalizeStoredAuthRecord(raw as DesktopPluginStoredAuthRecord)
    } catch {
      throw new Error(
        'Connector credentials could not be decrypted. Unlock the system credential store or restore access to the original device key. No data was changed.',
      )
    }
  }

  private encrypt(
    values: DesktopPluginStoredAuthRecord,
    cipher: PluginCredentialCipher,
    id: string,
  ): PluginAuthRecord {
    const serialized = JSON.stringify(values)
    const encryptedValues = cipher.encrypt(serialized, id)
    if (cipher.decrypt(encryptedValues, id) !== serialized)
      throw new Error(
        'Credential encryption verification failed; no data was changed.',
      )
    return { encryptedValues, updatedAt: new Date().toISOString() }
  }

  private migrate(
    store: PluginCredentialsFile,
    cipher: PluginCredentialCipher,
  ): boolean {
    // Verify all existing ciphertext before creating a replacement key or writing.
    const values = new Map<string, DesktopPluginStoredAuthRecord>()
    for (const [id, record] of Object.entries(store.plugins)) {
      let value: DesktopPluginStoredAuthRecord
      if (record.values === undefined) {
        value = this.decode(record, cipher, id)
      } else {
        value = normalizeStoredAuthRecord(record.values)
      }
      values.set(id, value)
    }
    let changed = false
    for (const [id, value] of values) {
      const record = store.plugins[id]
      if (
        record.values === undefined &&
        !(
          cipher.format === 'keyring-v1' &&
          !record.encryptedValues?.startsWith('keyring:v1:')
        )
      )
        continue
      store.plugins[id] = this.encrypt(value, cipher, id)
      changed = true
    }
    return changed
  }

  /** Hold the credential file lock across the one-time SQLite cutover. */
  migrateIntegrationRecords(consume: (records: Record<string, DesktopPluginStoredAuthRecord>, cipher: {
    seal(id: string, value: string): string;
    saveAuth(id: string, values: DesktopPluginStoredAuthRecord): void;
    flush(): Promise<void>;
  }) => Promise<void>): Promise<void> {
    return this.serial(async () => {
      const store = await readStore(this.storePath)
      if (!['bitsentry.integration-connections.v1', 'bitsentry.integration-resources.v1', 'bitsentry.integration-operations.v1'].some(key => Object.hasOwn(store.plugins, key))) return
      const cipher = this.cipherFactory()
      this.migrate(store, cipher)
      const keys = ['bitsentry.integration-connections.v1', 'bitsentry.integration-resources.v1', 'bitsentry.integration-operations.v1', 'bitsentry.integration-sqlite-cutover.v1']
      const records: Record<string, DesktopPluginStoredAuthRecord> = {}
      for (const key of keys) records[key] = store.plugins[key] ? this.decode(store.plugins[key], cipher, key) : {}
      await consume(records, {
        seal: (id, value) => {
          const encrypted = cipher.encrypt(value, `database:${id}`)
          if (cipher.decrypt(encrypted, `database:${id}`) !== value) throw new Error('Payload encryption verification failed')
          return encrypted
        },
        saveAuth: (id, values) => { store.plugins[id] = this.encrypt(values, cipher, id) },
        flush: () => writePrivateJsonFile(this.storePath, store, this.renameFile),
      })
      // Originals remain encrypted for backup verification; no legacy record is cleared here.
      store.plugins['bitsentry.integration-sqlite-cutover.v1'] = this.encrypt({ completed: 'true' }, cipher, 'bitsentry.integration-sqlite-cutover.v1')
      await writePrivateJsonFile(this.storePath, store, this.renameFile)
    })
  }

  /** Encrypt host database payloads using the same profile key and lock. */
  sealPayload(recordId: string, value: string): Promise<string> {
    return this.serial(async () => {
      const store = await readStore(this.storePath)
      const cipher = this.cipherFactory()
      if (this.migrate(store, cipher)) await writePrivateJsonFile(this.storePath, store, this.renameFile)
      const encrypted = cipher.encrypt(value, `database:${recordId}`)
      if (cipher.decrypt(encrypted, `database:${recordId}`) !== value) throw new Error('Payload encryption verification failed')
      return encrypted
    })
  }

  openPayload(recordId: string, value: string): Promise<string> {
    return this.serial(async () => this.cipherFactory().decrypt(value, `database:${recordId}`))
  }

  get(pluginId: string): Promise<DesktopPluginStoredAuthRecord> {
    return this.serial(async () => {
      const store = await readStore(this.storePath)
      if (!Object.hasOwn(store.plugins, pluginId)) return {}
      const cipher = this.cipherFactory()
      if (this.migrate(store, cipher)) await writePrivateJsonFile(this.storePath, store, this.renameFile)
      return this.decode(store.plugins[pluginId], cipher, pluginId)
    })
  }

  set(
    pluginId: string,
    values: DesktopPluginStoredAuthRecord,
  ): Promise<DesktopPluginStoredAuthRecord> {
    return this.serial(async () => {
      const normalized = normalizeStoredAuthRecord(values)
      const store = await readStore(this.storePath)
      const cipher = this.cipherFactory()
      this.migrate(store, cipher)
      if (Object.keys(normalized).length === 0) {
        Reflect.deleteProperty(store.plugins, pluginId)
      } else {
        Object.defineProperty(store.plugins, pluginId, {
          value: this.encrypt(normalized, cipher, pluginId),
          enumerable: true,
          writable: true,
          configurable: true,
        })
      }
      await writePrivateJsonFile(this.storePath, store, this.renameFile)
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
      const candidates = Object.entries(store.plugins).filter(([id, record]) => id.startsWith(prefix) && Date.parse(record.updatedAt) < newest)
      if (candidates.length === 0) return
      const used = await findUsed()
      const unused = new Set(candidates.map(([id]) => id).filter((id) => !used.has(id)))
      if (unused.size === 0) return
      store.plugins = Object.fromEntries(Object.entries(store.plugins).filter(([id]) => !unused.has(id)))
      await writePrivateJsonFile(this.storePath, store, this.renameFile)
    })
  }

  clear(pluginId: string): Promise<void> {
    return this.serial(async () => {
      const store = await readStore(this.storePath)
      if (!Object.hasOwn(store.plugins, pluginId)) return
      const cipher = this.cipherFactory()
      this.migrate(store, cipher)
      Reflect.deleteProperty(store.plugins, pluginId)
      await writePrivateJsonFile(this.storePath, store, this.renameFile)
    })
  }
}
