import type { DbRow } from "../desktop/desktop-database-client";
import { asIsoString } from "../../shared/values";
import {
  globalVariableInputSchema,
  globalVariablePatchSchema,
  type GlobalVariable,
  type GlobalVariableInput,
  type GlobalVariablePatch,
} from './globals.schemas'
import { openSecret, sealSecret, type RunbookSecretVault } from './runbook-secrets'

const DESKTOP_SCOPE = {
  product: 'bitsentry-desktop',
  owner: 'local_app',
} as const

type GlobalVariableRow = DbRow
type ResolvedGlobalDefinition = {
  key: string
  secure?: boolean
  description?: string
}

export interface DesktopGlobalVariablesDb {
  secretVault?: RunbookSecretVault
  globalVariable: {
    findMany(args: { orderBy: { key: 'asc' } }): Promise<GlobalVariableRow[]>
    findUnique(args: {
      where: { id?: string; key?: string }
    }): Promise<GlobalVariableRow | null>
    create(args: {
      data: {
        id: string
        key: string
        value: string | null
        description: string | null
        secure: boolean
        createdAt: string
        updatedAt: string
      }
    }): Promise<GlobalVariableRow>
    update(args: {
      where: { id: string }
      data: {
        key: string
        value: string | null
        description: string | null
        secure: boolean
        updatedAt: string
      }
    }): Promise<GlobalVariableRow>
    delete(args: { where: { id: string } }): Promise<GlobalVariableRow>
  }
}

function normalizeString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function normalizeGlobalVariablePatch(
  patch: GlobalVariablePatch,
): GlobalVariablePatch {
  const normalizedPatch = { ...patch }
  if (patch.key !== undefined) {
    normalizedPatch.key = patch.key.trim()
  }
  if (patch.description !== undefined) {
    normalizedPatch.description = normalizeString(patch.description)
  }

  return globalVariablePatchSchema.parse(normalizedPatch)
}

function rowString(value: unknown): string | undefined {
  if (typeof value === 'string') {
    return value
  }

  return undefined
}

function toResolvedGlobalDefinition(
  key: string,
  row: GlobalVariableRow,
  secure: boolean,
): ResolvedGlobalDefinition {
  const definition: ResolvedGlobalDefinition = { key }
  if (secure) {
    definition.secure = true
  }
  const description = rowString(row.description)
  if (description !== undefined) {
    definition.description = description
  }

  return definition
}

const EMPTY_SECRET = "A secret variable needs a value. Type the secret, then save again."

function isBlank(value: string | undefined): boolean {
  return value === undefined || value.trim().length === 0
}

function generateUuid(): string {
  return globalThis.crypto.randomUUID()
}

export class DesktopGlobalVariablesService {
  constructor(protected readonly db: DesktopGlobalVariablesDb) {}

  get secretVault(): RunbookSecretVault | undefined {
    return this.db.secretVault
  }

  async list(): Promise<GlobalVariable[]> {
    const rows = await this.db.globalVariable.findMany({
      orderBy: { key: 'asc' },
    })
    return rows.map((row) => this.toGlobalVariable(row))
  }

  async getByKey(key: string): Promise<GlobalVariable | null> {
    const normalizedKey = key.trim()
    if (normalizedKey.length === 0) {
      return null
    }

    const row = await this.db.globalVariable.findUnique({
      where: { key: normalizedKey },
    })
    if (row === null) {
      return null
    }

    return this.toGlobalVariable(row)
  }

  /** An import brings secret variables without their value; every other caller must give one. */
  async create(input: GlobalVariableInput, imported = false): Promise<GlobalVariable> {
    const parsed = globalVariableInputSchema.parse({
      ...input,
      key: input.key.trim(),
      description: normalizeString(input.description),
    })

    const existing = await this.db.globalVariable.findUnique({
      where: { key: parsed.key },
    })
    if (existing !== null) {
      throw new Error(`Global variable "${parsed.key}" already exists`)
    }

    const secure = parsed.secure === true
    const now = new Date().toISOString()
    let { value } = parsed
    if (secure) {
      if (isBlank(value) && !imported) throw new Error(EMPTY_SECRET)
      value = value === undefined || isBlank(value) ? undefined : await sealSecret(this.db.secretVault, value)
    }
    const created = await this.db.globalVariable.create({
      data: {
        id: generateUuid(),
        key: parsed.key,
        value: value ?? null,
        description: parsed.description ?? null,
        secure,
        createdAt: now,
        updatedAt: now,
      },
    })

    return this.toGlobalVariable(created)
  }

  async update(
    id: string,
    patch: GlobalVariablePatch,
  ): Promise<GlobalVariable | null> {
    const existing = await this.db.globalVariable.findUnique({
      where: { id },
    })
    if (existing === null) {
      return null
    }

    const parsed = normalizeGlobalVariablePatch(patch)
    const current = this.toGlobalVariable(existing)
    const nextKey = parsed.key ?? current.key
    await this.assertUniqueKey(id, nextKey, current.key)
    const secure = parsed.secure ?? current.secure === true
    let value = parsed.value ?? rowString(existing.value)
    if (secure) {
      // A blank field keeps the saved secret.
      if (isBlank(value)) value = rowString(existing.value)
      if (value === undefined || isBlank(value)) throw new Error(EMPTY_SECRET)
      value = await sealSecret(this.db.secretVault, value)
    } else if (current.secure === true && parsed.value === undefined) {
      throw new Error('Type a new value before you make a secret variable visible.')
    }

    const updated = await this.db.globalVariable.update({
      where: { id },
      data: {
        key: nextKey,
        value: value ?? null,
        description: parsed.description ?? current.description ?? null,
        secure,
        updatedAt: new Date().toISOString(),
      },
    })

    return this.toGlobalVariable(updated)
  }

  async delete(id: string): Promise<{ deleted: boolean }> {
    const existing = await this.db.globalVariable.findUnique({
      where: { id },
    })

    if (existing === null) {
      return { deleted: false }
    }

    await this.db.globalVariable.delete({ where: { id } })
    return { deleted: true }
  }

  /** The values for one run. A secret that cannot be opened stops only the runbooks that use it. */
  async loadResolvedGlobals(runbook?: unknown): Promise<{
    values: Record<string, string>
    definitions: ResolvedGlobalDefinition[]
    secureKeys: Set<string>
  }> {
    const rows = await this.db.globalVariable.findMany({
      orderBy: { key: 'asc' },
    })
    const usedIn = JSON.stringify(runbook ?? '')
    const values: Record<string, string> = {}
    const definitions: ResolvedGlobalDefinition[] = []
    const secureKeys = new Set<string>()
    for (const row of rows) {
      const key = String(row.key)
      const secure = row.secure === true
      const value = rowString(row.value)
      definitions.push(toResolvedGlobalDefinition(key, row, secure))
      if (secure) secureKeys.add(key)
      try {
        const opened = secure ? await this.openSaved(value) : value
        if (opened !== undefined) values[key] = opened
      } catch (cause) {
        if (new RegExp(`globals\\.${key}(?![\\w.-])`).test(usedIn)) throw new Error(`Global variable "${key}": ${(cause as Error).message}`, { cause })
      }
    }
    return { values, definitions, secureKeys }
  }

  private async openSaved(value: string | undefined): Promise<string> {
    if (value === undefined || isBlank(value)) throw new Error(EMPTY_SECRET)
    return openSecret(this.db.secretVault, value)
  }

  protected async assertUniqueKey(
    id: string,
    nextKey: string,
    currentKey: string,
  ): Promise<void> {
    if (nextKey === currentKey) {
      return
    }

    const duplicate = await this.db.globalVariable.findUnique({
      where: { key: nextKey },
    })
    if (duplicate !== null && String(duplicate.id) !== id) {
      throw new Error(`Global variable "${nextKey}" already exists`)
    }
  }

  protected toGlobalVariable(row: GlobalVariableRow): GlobalVariable {
    const secure = row.secure === true
    let storedValue: string | undefined
    if (typeof row.value === 'string') {
      storedValue = row.value
    }

    const variable: GlobalVariable = {
      id: String(row.id),
      key: String(row.key),
      scope: DESKTOP_SCOPE,
      createdAt: asIsoString(row.createdAt),
      updatedAt: asIsoString(row.updatedAt),
    }
    if (!secure && storedValue !== undefined) {
      variable.value = storedValue
    }
    if (typeof row.description === 'string') {
      variable.description = row.description
    }
    if (secure) {
      variable.secure = true
    }

    return variable
  }
}
