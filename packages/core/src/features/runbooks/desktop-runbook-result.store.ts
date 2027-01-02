import type { RunbookExecutionRecord, RunbookExecutionSnapshot } from './runbooks.schemas'
import log from 'electron-log'
import { z } from 'zod'
import type { DbRow, FindManyArgs, WhereInput } from '../desktop/desktop-database-client'
import { isProcessOwnerGone } from '../../shared/process-owner'
import { asString, isRecord } from '../../shared/values'
import {
  createInterruptedExecutionSnapshot,
  isTerminalExecutionStatus,
  parseExecutionSnapshot as parseSharedExecutionSnapshot,
} from './execution'
import { stringifyRunContext, withoutTypedLogins } from './hidden-values'

export const RUNBOOK_EXECUTION_INTERRUPTED_MESSAGE =
  'Execution interrupted because the desktop app restarted before completion.'
export const DEFAULT_RUNBOOK_EXECUTION_HEARTBEAT_GRACE_MS = 60_000

/** A run from before typed-in logins were hidden still has them in its saved text. */
export function parseExecutionSnapshot(value: string | null | undefined): RunbookExecutionRecord | null {
  const run = parseSharedExecutionSnapshot(value)
  return run === null ? null : withoutTypedLogins(run)
}

function logSkippedRecovery(error: unknown, context: { resultId: string; executionId: string }): void {
  log.error('[runbooks] Stale-session recovery skipped result', context, error)
}

function snapshotSessionWhere(resultId: string, snapshot: RunbookExecutionSnapshot) {
  if (isTerminalExecutionStatus(snapshot.status)) {
    return {
      id: resultId,
      OR: [{ status: "running" }, { status: snapshot.status }],
    };
  }
  return { id: resultId, status: snapshot.status };
}

type OptionalStartedAt = { startedAt?: string };

interface RunbookResultContext {
  runbook: {
    revisionNumber: number
  }
}

interface RunbookResultRunbook {
  id: string
  title: string
}

type DesktopRunbookResultRow = DbRow

interface InvestigationSessionTable {
  create(args: {
    data: DbRow
  }): Promise<DesktopRunbookResultRow>
  update(args: {
    where: { id: string }
    data: DbRow
  }): Promise<DesktopRunbookResultRow>
  updateMany(args: {
    where?: WhereInput
    data: DbRow
  }): Promise<{ count: number }>
  findUnique(args: {
    where: WhereInput
  }): Promise<DesktopRunbookResultRow | null>
  findFirst(args: FindManyArgs): Promise<DesktopRunbookResultRow | null>
  findMany(args: FindManyArgs): Promise<DesktopRunbookResultRow[]>
}

type SqliteScalarParameter = string | number | bigint | Buffer | null

export interface DesktopRunbookResultDatabase {
  investigationSession: InvestigationSessionTable
  auditLog?: {
    create(args: { data: DbRow }): Promise<DbRow>
  }
  $executeRaw(
    query: TemplateStringsArray | string,
    ...parameters: SqliteScalarParameter[]
  ): Promise<number>
  $queryRaw<T = DesktopRunbookResultRow>(
    query: TemplateStringsArray | string,
    ...parameters: SqliteScalarParameter[]
  ): Promise<T[]>
  $transaction?<T>(operation: () => Promise<T>): Promise<T>
}

interface PersistedSnapshotSummary {
  status: RunbookExecutionSnapshot['status']
  snapshotVersion: RunbookExecutionSnapshot['snapshotVersion']
  stepStatuses: string[]
}

const LAST_WRITE_CACHE_SIZE = 32

interface PersistedSnapshotWrite {
  json: string
  summary: PersistedSnapshotSummary
}

function summarizeSnapshot(snapshot: RunbookExecutionSnapshot): PersistedSnapshotSummary {
  return {
    status: snapshot.status,
    snapshotVersion: snapshot.snapshotVersion,
    stepStatuses: snapshot.steps.map((step) => step.status),
  }
}

function isStateTransitionSnapshot(
  current: PersistedSnapshotSummary,
  next: RunbookExecutionSnapshot,
): boolean {
  if (current.status !== next.status || isTerminalExecutionStatus(next.status)) {
    return true
  }
  if (current.stepStatuses.length !== next.steps.length) {
    return true
  }
  for (let index = 0; index < next.steps.length; index += 1) {
    if (current.stepStatuses[index] !== next.steps[index]?.status) {
      return true
    }
  }
  return false
}

function asIsoTimestamp(value: unknown): string | null {
  if (value === null || value === undefined) {
    return null
  }

  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString()
  }

  if (typeof value !== 'string') {
    return null
  }

  const timestamp = new Date(value)
  return Number.isNaN(timestamp.getTime()) ? value : timestamp.toISOString()
}

function parseRowExecutionSnapshot(row: unknown): RunbookExecutionRecord | null {
  if (!isRecord(row)) {
    return null
  }

  return parseExecutionSnapshot(asString(row.executionSnapshotJson))
}

function parseStoredExecution(row: DbRow | null): { resultId: string; execution: RunbookExecutionRecord } | null {
  const execution = parseRowExecutionSnapshot(row)
  const resultId = asString(row?.id)
  return execution === null || resultId.length === 0 ? null : { resultId, execution }
}

export interface CreateRunbookResultSessionInput {
  resultId: string
  executionId: string
  ownerId: string
  requestKey?: string
  incidentThreadId?: string
  runbook: RunbookResultRunbook
  context: RunbookResultContext
  snapshot: RunbookExecutionSnapshot
}

export interface RunbookResultPersistence {
  createRunbookResultSession(input: CreateRunbookResultSessionInput): Promise<void>
  saveExecutionSnapshot(resultId: string, snapshot: RunbookExecutionSnapshot): Promise<void>
  applyExecutionSnapshotEvent(
    resultId: string,
    input: ApplyExecutionSnapshotEventInput,
  ): Promise<ExecutionSnapshotEventOutcome>
  getExecutionSnapshotByExecutionId(executionId: string): Promise<RunbookExecutionSnapshot | null>
  getExecutionSnapshotByResultId(resultId: string): Promise<RunbookExecutionSnapshot | null>
  getExecutionByRequestKey(
    runbookId: string,
    requestKey: string,
  ): Promise<{ resultId: string; execution: RunbookExecutionSnapshot } | null>
  getLatestExecutionSnapshotByIncidentThreadId(
    incidentThreadId: string,
  ): Promise<RunbookExecutionSnapshot | null>
  getLatestExecutionByIncidentThreadId(
    incidentThreadId: string,
  ): Promise<{ resultId: string; execution: RunbookExecutionSnapshot } | null>
  touchExecutionHeartbeat(
    executionId: string,
    ownerId: string,
    timestamp?: string,
  ): Promise<void>
  requestExecutionCancellation(
    executionId: string,
    requestedAt?: string,
  ): Promise<boolean>
  isExecutionCancellationRequested(executionId: string): Promise<boolean>
  completeExecutionControl(
    executionId: string,
    ownerId: string,
    completedAt?: string,
  ): Promise<void>
  markStaleRunningSessionsFailed(options?: {
    heartbeatGraceMs?: number
    onRowError?: (
      error: unknown,
      context: { resultId: string; executionId: string },
    ) => void
  }): Promise<number>
}

export interface ApplyExecutionSnapshotEventInput {
  eventId: string
  expectedSnapshotVersion: number
  snapshot: RunbookExecutionSnapshot
  heartbeat?: {
    ownerId: string
    timestamp: string
  }
}
export const executionSnapshotEventOutcomeSchema = z.enum([
  "accepted",
  "duplicate",
  "stale",
]);

export type ExecutionSnapshotEventOutcome = z.infer<typeof executionSnapshotEventOutcomeSchema>

type ExecutionControlRow = DesktopRunbookResultRow & {
  ownerId?: string
  heartbeatAt?: string | null
  cancelRequestedAt?: string | null
  completedAt?: string | null
}

export class SqliteRunbookResultStore implements RunbookResultPersistence {
  private transactionQueue: Promise<void> = Promise.resolve()
  private readonly lastWrites = new Map<string, PersistedSnapshotWrite>()

  constructor(private readonly db: DesktopRunbookResultDatabase) {}

  private async createExecutionControlRow(
    executionId: string,
    ownerId: string,
    startedAt: string,
  ): Promise<void> {
    await this.db.$executeRaw`
      INSERT INTO "RunbookExecutionControl" (
        "executionId",
        "ownerId",
        "heartbeatAt",
        "cancelRequestedAt",
        "completedAt",
        "createdAt",
        "updatedAt"
      ) VALUES (
        ${executionId},
        ${ownerId},
        ${startedAt},
        NULL,
        NULL,
        ${startedAt},
        ${startedAt}
      )
      ON CONFLICT("executionId") DO UPDATE SET
        "ownerId" = excluded."ownerId",
        "heartbeatAt" = excluded."heartbeatAt",
        "cancelRequestedAt" = NULL,
        "completedAt" = NULL,
        "updatedAt" = excluded."updatedAt"
    `
  }

  async createRunbookResultSession(
    input: CreateRunbookResultSessionInput,
  ): Promise<void> {
    return this.inTransaction(async () => {
      const now = new Date().toISOString()
      await this.createExecutionControlRow(
        input.executionId,
        input.ownerId,
        input.snapshot.startedAt,
      )
      await this.db.investigationSession.create({
        data: {
          id: input.resultId,
          runbookId: input.runbook.id,
          runbookVersionId: null,
          runbookTitle: input.runbook.title,
          runbookRequestKey: input.requestKey ?? null,
          runbookRevisionNumber: input.context.runbook.revisionNumber,
          runbookContextJson: stringifyRunContext(input.context),
          executionId: input.executionId,
          incidentThreadId: input.incidentThreadId ?? null,
          executionSnapshotJson: JSON.stringify(input.snapshot),
          status: input.snapshot.status,
          startedAt: input.snapshot.startedAt,
          completedAt: input.snapshot.completedAt ?? null,
          prompt: '',
          createdAt: input.snapshot.startedAt,
          updatedAt: now,
        },
      })
    })
  }

  async saveExecutionSnapshot(
    resultId: string,
    snapshot: RunbookExecutionSnapshot,
  ): Promise<void> {
    const json = await this.persistExecutionSnapshot(resultId, snapshot)
    await this.assertSessionRowMatchesSnapshot(resultId, snapshot, json)
  }

  private async persistExecutionSnapshot(
    resultId: string,
    snapshot: RunbookExecutionSnapshot,
  ): Promise<string> {
    this.lastWrites.delete(resultId)
    if (isTerminalExecutionStatus(snapshot.status) && snapshot.completedAt === undefined) {
      throw new Error(
        `Runbook execution '${snapshot.executionId}' terminal snapshot is missing completedAt`,
      )
    }

    const updatedAt = new Date().toISOString()
    const json = JSON.stringify(snapshot)
    const updateResult = await this.db.investigationSession.updateMany({
      where: snapshotSessionWhere(resultId, snapshot),
      data: {
        status: snapshot.status,
        completedAt: snapshot.completedAt ?? null,
        executionSnapshotJson: json,
        updatedAt,
      },
    })
    if (updateResult.count !== 1) {
      throw new Error(
        `Runbook execution '${snapshot.executionId}' snapshot could not update its session row monotonically`,
      )
    }
    if (!isTerminalExecutionStatus(snapshot.status)) {
      this.rememberWrite(resultId, { json, summary: summarizeSnapshot(snapshot) })
    }
    return json
  }

  private rememberWrite(resultId: string, write: PersistedSnapshotWrite): void {
    this.lastWrites.set(resultId, write)
    if (this.lastWrites.size <= LAST_WRITE_CACHE_SIZE) return
    const oldest = this.lastWrites.keys().next().value
    if (oldest !== undefined) this.lastWrites.delete(oldest)
  }

  private async readPersistedSnapshotSummary(resultId: string): Promise<PersistedSnapshotSummary | null> {
    const row = await this.db.investigationSession.findUnique({ where: { id: resultId } })
    const lastWrite = this.lastWrites.get(resultId)
    if (lastWrite !== undefined && isRecord(row) && row.executionSnapshotJson === lastWrite.json) {
      return lastWrite.summary
    }
    const current = parseRowExecutionSnapshot(row)
    return current === null ? null : summarizeSnapshot(current)
  }

  async applyExecutionSnapshotEvent(
    resultId: string,
    input: ApplyExecutionSnapshotEventInput,
  ): Promise<ExecutionSnapshotEventOutcome> {
    let writtenJson: string | undefined
    const outcome = await this.inTransaction(async () => {
      const existing = await this.db.$queryRaw<{ eventId: string }>`
        SELECT "eventId"
        FROM "RunbookExecutionEventJournal"
        WHERE "executionId" = ${input.snapshot.executionId}
          AND "eventId" = ${input.eventId}
        LIMIT 1
      `
      if (existing.length > 0) {
        return 'duplicate'
      }

      const current = await this.readPersistedSnapshotSummary(resultId)
      if (
        current === null ||
        current.snapshotVersion !== input.expectedSnapshotVersion ||
        (current.status !== 'running' && current.status !== input.snapshot.status)
      ) {
        return 'stale'
      }

      const stateTransition = isStateTransitionSnapshot(current, input.snapshot)
      writtenJson = await this.persistExecutionSnapshot(resultId, input.snapshot)
      if (input.heartbeat !== undefined && !isTerminalExecutionStatus(input.snapshot.status)) {
        await this.touchExecutionHeartbeat(
          input.snapshot.executionId,
          input.heartbeat.ownerId,
          input.heartbeat.timestamp,
        )
      }
      if (stateTransition) {
        const appliedAt = new Date().toISOString()
        await this.recordExecutionSnapshotAudit({
          resultId,
          executionId: input.snapshot.executionId,
          eventId: input.eventId,
          expectedSnapshotVersion: input.expectedSnapshotVersion,
          acceptedSnapshotVersion: input.snapshot.snapshotVersion,
          status: input.snapshot.status,
          acceptedAt: appliedAt,
        })
        await this.db.$executeRaw`
          INSERT INTO "RunbookExecutionEventJournal" (
            "executionId", "eventId", "resultId", "expectedSnapshotVersion",
            "acceptedSnapshotVersion", "acceptedAt"
          ) VALUES (
            ${input.snapshot.executionId}, ${input.eventId}, ${resultId},
            ${input.expectedSnapshotVersion}, ${input.snapshot.snapshotVersion ?? 0},
            ${appliedAt}
          )
        `
        if (isTerminalExecutionStatus(input.snapshot.status)) {
          await this.db.$executeRaw`
            DELETE FROM "RunbookExecutionEventJournal"
            WHERE "executionId" = ${input.snapshot.executionId}
              AND "eventId" <> ${input.eventId}
          `
        }
      }
      return 'accepted'
    })

    if (outcome === 'accepted') {
      // Verification is deliberately post-commit. A diagnostic mismatch must
      // never roll back a valid terminal row and its accepted event journal.
      await this.assertSessionRowMatchesSnapshot(resultId, input.snapshot, writtenJson)
    }

    return outcome
  }

  async getExecutionSnapshotByExecutionId(
    executionId: string,
  ): Promise<RunbookExecutionRecord | null> {
    const row = await this.db.investigationSession.findUnique({
      where: { executionId },
    })
    return parseRowExecutionSnapshot(row)
  }

  async getExecutionSnapshotByResultId(
    resultId: string,
  ): Promise<RunbookExecutionRecord | null> {
    const row = await this.db.investigationSession.findUnique({
      where: { id: resultId },
    })
    return parseRowExecutionSnapshot(row)
  }

  async getExecutionByRequestKey(
    runbookId: string,
    requestKey: string,
  ): Promise<{ resultId: string; execution: RunbookExecutionRecord } | null> {
    const row = await this.db.investigationSession.findFirst({
      where: { runbookId, runbookRequestKey: requestKey },
      orderBy: { createdAt: 'asc' },
    })
    return parseStoredExecution(row)
  }

  async getLatestExecutionSnapshotByIncidentThreadId(
    incidentThreadId: string,
  ): Promise<RunbookExecutionRecord | null> {
    const latest = await this.getLatestExecutionByIncidentThreadId(
      incidentThreadId,
    )
    return latest?.execution ?? null
  }

  async getLatestExecutionByIncidentThreadId(
    incidentThreadId: string,
  ): Promise<{ resultId: string; execution: RunbookExecutionRecord } | null> {
    const row = await this.db.investigationSession.findFirst({
      where: { incidentThreadId },
      orderBy: { startedAt: 'desc', updatedAt: 'desc' },
    })
    return parseStoredExecution(row)
  }

  async touchExecutionHeartbeat(
    executionId: string,
    ownerId: string,
    timestamp = new Date().toISOString(),
  ): Promise<void> {
    await this.db.$executeRaw`
      INSERT INTO "RunbookExecutionControl" (
        "executionId",
        "ownerId",
        "heartbeatAt",
        "cancelRequestedAt",
        "completedAt",
        "createdAt",
        "updatedAt"
      ) VALUES (
        ${executionId},
        ${ownerId},
        ${timestamp},
        NULL,
        NULL,
        ${timestamp},
        ${timestamp}
      )
      ON CONFLICT("executionId") DO UPDATE SET
        "ownerId" = excluded."ownerId",
        "heartbeatAt" = excluded."heartbeatAt",
        "updatedAt" = excluded."updatedAt"
    `
  }

  async requestExecutionCancellation(
    executionId: string,
    requestedAt = new Date().toISOString(),
  ): Promise<boolean> {
    const changes = await this.db.$executeRaw`
      UPDATE "RunbookExecutionControl"
      SET
        "cancelRequestedAt" = COALESCE("cancelRequestedAt", ${requestedAt}),
        "updatedAt" = ${requestedAt}
      WHERE "executionId" = ${executionId}
        AND "completedAt" IS NULL
    `

    return Number(changes) > 0
  }

  async isExecutionCancellationRequested(executionId: string): Promise<boolean> {
    const row = await this.findExecutionControlRow(executionId)
    return (
      row !== null &&
      row.cancelRequestedAt !== null &&
      row.cancelRequestedAt !== undefined &&
      (row.completedAt === null || row.completedAt === undefined)
    )
  }

  async completeExecutionControl(
    executionId: string,
    ownerId: string,
    completedAt = new Date().toISOString(),
  ): Promise<void> {
    await this.db.$executeRaw`
      UPDATE "RunbookExecutionControl"
      SET
        "ownerId" = ${ownerId},
        "heartbeatAt" = ${completedAt},
        "completedAt" = ${completedAt},
        "updatedAt" = ${completedAt}
      WHERE "executionId" = ${executionId}
    `
  }

  async markStaleRunningSessionsFailed(
    options?: {
      heartbeatGraceMs?: number
      onRowError?: (
        error: unknown,
        context: { resultId: string; executionId: string },
      ) => void
    },
  ): Promise<number> {
    const rows = await this.db.investigationSession.findMany({
      where: { status: 'running' },
    })

    let updatedCount = 0
    const completedAt = new Date().toISOString()
    const heartbeatGraceMs =
      options?.heartbeatGraceMs ?? DEFAULT_RUNBOOK_EXECUTION_HEARTBEAT_GRACE_MS
    const staleHeartbeatBefore = Date.now() - heartbeatGraceMs
    const onRowError = options?.onRowError ?? logSkippedRecovery

    for (const row of rows) {
      if (!isRecord(row)) continue
      const resultId = asString(row.id)
      if (resultId.length === 0) continue
      const executionId = asString(row.executionId)

      // Startup recovery must never be fatal: a row this sweep cannot reconcile
      // is exactly the kind of row it exists to clean up, so report it and keep
      // going instead of aborting the sweep (and, at startup, the whole app).
      try {
        const persistedSnapshot = parseRowExecutionSnapshot(row)
        if (
          persistedSnapshot !== null &&
          isTerminalExecutionStatus(persistedSnapshot.status)
        ) {
          await this.inTransaction(async () => {
            await this.reconcileTerminalSessionRow(
              resultId,
              persistedSnapshot,
            )
          })
          await this.assertSessionRowMatchesSnapshot(
            resultId,
            persistedSnapshot,
          )
          continue
        }

        if (await this.hasActiveExecutionControl(executionId, staleHeartbeatBefore)) {
          continue
        }

        await this.inTransaction(async () => {
          await this.markSessionInterrupted(resultId, row, completedAt)
          await this.recordStaleRecoveryAudit(resultId, executionId, completedAt)
          if (executionId.length > 0) {
            await this.completeExecutionControl(executionId, 'stale-recovery', completedAt)
          }
        })
        updatedCount += 1
      } catch (error) {
        onRowError(error, { resultId, executionId })
      }
    }

    return updatedCount
  }

  private async findExecutionControlRow(
    executionId: string,
  ): Promise<ExecutionControlRow | null> {
    const rows = await this.db.$queryRaw<ExecutionControlRow>`
      SELECT "ownerId", "heartbeatAt", "cancelRequestedAt", "completedAt"
      FROM "RunbookExecutionControl"
      WHERE "executionId" = ${executionId}
      LIMIT 1
    `

    return rows[0] ?? null
  }

  private async hasActiveExecutionControl(
    executionId: string,
    staleHeartbeatBefore: number,
  ): Promise<boolean> {
    if (executionId.length === 0) {
      return false
    }

    const control = await this.findExecutionControlRow(executionId)
    if (
      control === null ||
      (control.completedAt !== null && control.completedAt !== undefined) ||
      // A killed app leaves a fresh heartbeat behind.
      isProcessOwnerGone(asString(control.ownerId).split(':')[0])
    ) {
      return false
    }

    const heartbeatAt = this.parseHeartbeatAt(control.heartbeatAt)
    return Number.isFinite(heartbeatAt) && heartbeatAt >= staleHeartbeatBefore
  }

  private parseHeartbeatAt(value: string | null | undefined): number {
    if (value === null || value === undefined || value.length === 0) {
      return Number.NaN
    }

    return Date.parse(value)
  }

  private interruptedSnapshotJson(
    session: DbRow,
    completedAt: string,
  ): string | null {
    const snapshot = parseExecutionSnapshot(asString(session.executionSnapshotJson))
    if (snapshot === null) {
      return null
    }

    return JSON.stringify(
      createInterruptedExecutionSnapshot(snapshot, {
        completedAt,
        errorMessage: RUNBOOK_EXECUTION_INTERRUPTED_MESSAGE,
      }),
    )
  }

  private async markSessionInterrupted(
    resultId: string,
    session: DbRow,
    completedAt: string,
  ): Promise<void> {
    this.lastWrites.delete(resultId)
    const startedAt = asString(session.startedAt)
    const startedAtField: OptionalStartedAt = {}
    if (startedAt.length > 0) startedAtField.startedAt = startedAt
    await this.db.investigationSession.update({
      where: { id: resultId },
      data: {
        status: 'failed',
        ...startedAtField,
        completedAt,
        executionSnapshotJson: this.interruptedSnapshotJson(session, completedAt),
        updatedAt: completedAt,
      },
    })
  }

  private async reconcileTerminalSessionRow(
    resultId: string,
    snapshot: RunbookExecutionSnapshot,
  ): Promise<void> {
    this.lastWrites.delete(resultId)
    if (snapshot.completedAt === undefined) {
      throw new Error(
        `Runbook execution '${snapshot.executionId}' terminal snapshot is missing completedAt`,
      )
    }

    // `status: 'running'` doubles as an optimistic-concurrency guard, so a
    // count of 0 means another writer already reconciled this row. The caller
    // validates the committed end state after this transaction finishes.
    const updateResult = await this.db.investigationSession.updateMany({
      where: { id: resultId, status: 'running' },
      data: {
        status: snapshot.status,
        completedAt: snapshot.completedAt,
        executionSnapshotJson: JSON.stringify(snapshot),
        updatedAt: new Date().toISOString(),
      },
    })
    if (updateResult.count > 1) {
      throw new Error(
        `Runbook execution '${snapshot.executionId}' reconciled more than one session row`,
      )
    }
  }

  private async assertSessionRowMatchesSnapshot(
    resultId: string,
    snapshot: RunbookExecutionSnapshot,
    writtenJson?: string,
  ): Promise<void> {
    const row = await this.db.investigationSession.findUnique({
      where: { id: resultId },
    })
    const rowStatus = asString(row?.status)
    const rowCompletedAt = asIsoTimestamp(row?.completedAt)
    const expectedCompletedAt = asIsoTimestamp(snapshot.completedAt)
    if (
      writtenJson !== undefined &&
      row?.executionSnapshotJson === writtenJson &&
      rowStatus === snapshot.status &&
      rowCompletedAt === expectedCompletedAt
    ) {
      return
    }
    const persistedSnapshot = parseRowExecutionSnapshot(row)

    if (
      rowStatus !== snapshot.status ||
      persistedSnapshot?.status !== snapshot.status ||
      persistedSnapshot?.snapshotVersion !== snapshot.snapshotVersion ||
      rowCompletedAt !== expectedCompletedAt
    ) {
      // Name the mismatching fields: an opaque message here previously made a
      // startup failure impossible to diagnose without a debugger.
      throw new Error(
        `Runbook execution '${snapshot.executionId}' session row is inconsistent with its persisted snapshot ` +
          `(row.status=${JSON.stringify(rowStatus)} expected ${JSON.stringify(snapshot.status)}; ` +
          `snapshot.status=${JSON.stringify(persistedSnapshot?.status)}; ` +
          `snapshot.version=${JSON.stringify(persistedSnapshot?.snapshotVersion)} expected ${JSON.stringify(snapshot.snapshotVersion)}; ` +
          `row.completedAt=${JSON.stringify(rowCompletedAt)} expected ${JSON.stringify(expectedCompletedAt)})`,
      )
    }
  }

  private async inTransaction<T>(operation: () => Promise<T>): Promise<T> {
    // better-sqlite3 has one transaction per connection. Runbook executions
    // intentionally continue in parallel, so their snapshot events can reach
    // this store concurrently. Serialize just the transaction boundary rather
    // than the executions themselves.
    const previous = this.transactionQueue
    let release: (() => void) | undefined
    this.transactionQueue = new Promise<void>((resolve) => {
      release = resolve
    })

    await previous
    try {
      if (this.db.$transaction === undefined) {
        return await operation()
      }
      return await this.db.$transaction(operation)
    } finally {
      release?.()
    }
  }

  private async recordStaleRecoveryAudit(
    resultId: string,
    executionId: string,
    completedAt: string,
  ): Promise<void> {
    if (this.db.auditLog === undefined) {
      return
    }

    await this.db.auditLog.create({
      data: {
        action: 'runbook.execution.interrupted_after_restart',
        userId: null,
        details: JSON.stringify({
          resultId,
          executionId,
          completionReason: 'app_shutdown',
          completedAt,
          recoveredAt: completedAt,
        }),
      },
    })
  }

  private async recordExecutionSnapshotAudit(input: {
    resultId: string
    executionId: string
    eventId: string
    expectedSnapshotVersion: number
    acceptedSnapshotVersion: number | undefined
    status: RunbookExecutionRecord['status']
    acceptedAt: string
  }): Promise<void> {
    if (this.db.auditLog === undefined) {
      return
    }

    await this.db.auditLog.create({
      data: {
        action: 'runbook.execution.snapshot_applied',
        userId: null,
        // Do not persist the snapshot, action input, tool output, or variables.
        details: JSON.stringify(input),
      },
    })
  }
}
