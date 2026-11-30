import { z } from 'zod'
import {
  createInterruptedExecutionSnapshot,
  parseExecutionSnapshot as parseSharedExecutionSnapshot,
} from './execution'

export const RUNBOOK_EXECUTION_INTERRUPTED_MESSAGE =
  'Execution interrupted because the desktop app restarted before completion.'
export const DEFAULT_RUNBOOK_EXECUTION_HEARTBEAT_GRACE_MS = 60_000

export const parseExecutionSnapshot = parseSharedExecutionSnapshot

type RunbookExecutionRecord = NonNullable<
  ReturnType<typeof parseSharedExecutionSnapshot>
>

function snapshotSessionWhere(resultId: string, snapshot: RunbookExecutionRecord) {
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

type DesktopRunbookResultRow = Record<string, unknown>

interface InvestigationSessionTable {
  create(args: {
    data: Record<string, unknown>
  }): Promise<DesktopRunbookResultRow>
  update(args: {
    where: { id: string }
    data: Record<string, unknown>
  }): Promise<DesktopRunbookResultRow>
  updateMany(args: {
    where?: Record<string, unknown>
    data: Record<string, unknown>
  }): Promise<{ count: number }>
  findUnique(args: {
    where: Record<string, unknown>
  }): Promise<DesktopRunbookResultRow | null>
  findFirst(args: Record<string, unknown>): Promise<DesktopRunbookResultRow | null>
  findMany(args: Record<string, unknown>): Promise<DesktopRunbookResultRow[]>
}

export interface DesktopRunbookResultDatabase {
  investigationSession: InvestigationSessionTable
  auditLog?: {
    create(args: { data: Record<string, unknown> }): Promise<unknown>
  }
  $executeRawUnsafe(query: string): Promise<unknown>
  $queryRawUnsafe<T extends DesktopRunbookResultRow = DesktopRunbookResultRow>(
    query: string,
  ): Promise<T[]>
  $transaction?<T>(operation: () => Promise<T>): Promise<T>
}

const runbookSessionRowSchema = z.record(z.string(), z.unknown())

function isTerminalExecutionStatus(
  status: RunbookExecutionRecord['status'],
): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled'
}

function asString(value: unknown, fallback = ''): string {
  if (typeof value === 'string') {
    return value
  }

  return fallback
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
  if (row === null || row === undefined) {
    return null
  }

  const session = runbookSessionRowSchema.parse(row)
  return parseExecutionSnapshot(asString(session.executionSnapshotJson))
}

export interface CreateRunbookResultSessionInput {
  resultId: string
  executionId: string
  ownerId: string
  requestKey?: string
  incidentThreadId?: string
  runbook: RunbookResultRunbook
  context: RunbookResultContext
  snapshot: RunbookExecutionRecord
}

export interface RunbookResultPersistence {
  createRunbookResultSession(input: CreateRunbookResultSessionInput): Promise<void>
  saveExecutionSnapshot(resultId: string, snapshot: RunbookExecutionRecord): Promise<void>
  applyExecutionSnapshotEvent(
    resultId: string,
    input: ApplyExecutionSnapshotEventInput,
  ): Promise<ExecutionSnapshotEventOutcome>
  getExecutionSnapshotByExecutionId(executionId: string): Promise<RunbookExecutionRecord | null>
  getExecutionSnapshotByResultId(resultId: string): Promise<RunbookExecutionRecord | null>
  getExecutionByRequestKey(
    runbookId: string,
    requestKey: string,
  ): Promise<{ resultId: string; execution: RunbookExecutionRecord } | null>
  getLatestExecutionSnapshotByIncidentThreadId(
    incidentThreadId: string,
  ): Promise<RunbookExecutionRecord | null>
  getLatestExecutionByIncidentThreadId(
    incidentThreadId: string,
  ): Promise<{ resultId: string; execution: RunbookExecutionRecord } | null>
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
  snapshot: RunbookExecutionRecord
}
export const executionSnapshotEventOutcomeSchema = z.enum([
  "accepted",
  "duplicate",
  "stale",
]);

export type ExecutionSnapshotEventOutcome = z.infer<typeof executionSnapshotEventOutcomeSchema>

type ExecutionControlRow = DesktopRunbookResultRow & {
  heartbeatAt?: string | null
  cancelRequestedAt?: string | null
  completedAt?: string | null
}

export class SqliteRunbookResultStore implements RunbookResultPersistence {
  private transactionQueue: Promise<void> = Promise.resolve()

  constructor(private readonly db: DesktopRunbookResultDatabase) {}

  private async createExecutionControlRow(
    executionId: string,
    ownerId: string,
    startedAt: string,
  ): Promise<void> {
    const safeExecutionId = executionId.replace(/'/g, "''")
    const safeOwnerId = ownerId.replace(/'/g, "''")
    const safeStartedAt = startedAt.replace(/'/g, "''")

    await this.db.$executeRawUnsafe(`
      INSERT INTO "RunbookExecutionControl" (
        "executionId",
        "ownerId",
        "heartbeatAt",
        "cancelRequestedAt",
        "completedAt",
        "createdAt",
        "updatedAt"
      ) VALUES (
        '${safeExecutionId}',
        '${safeOwnerId}',
        '${safeStartedAt}',
        NULL,
        NULL,
        '${safeStartedAt}',
        '${safeStartedAt}'
      )
      ON CONFLICT("executionId") DO UPDATE SET
        "ownerId" = excluded."ownerId",
        "heartbeatAt" = excluded."heartbeatAt",
        "cancelRequestedAt" = NULL,
        "completedAt" = NULL,
        "updatedAt" = excluded."updatedAt"
    `)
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
          runbookContextJson: JSON.stringify(input.context),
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
    snapshot: RunbookExecutionRecord,
  ): Promise<void> {
    await this.persistExecutionSnapshot(resultId, snapshot)
    await this.assertSessionRowMatchesSnapshot(resultId, snapshot)
  }

  private async persistExecutionSnapshot(
    resultId: string,
    snapshot: RunbookExecutionRecord,
  ): Promise<void> {
    if (isTerminalExecutionStatus(snapshot.status) && snapshot.completedAt === undefined) {
      throw new Error(
        `Runbook execution '${snapshot.executionId}' terminal snapshot is missing completedAt`,
      )
    }

    const updatedAt = new Date().toISOString()
    const updateResult = await this.db.investigationSession.updateMany({
      where: snapshotSessionWhere(resultId, snapshot),
      data: {
        status: snapshot.status,
        completedAt: snapshot.completedAt ?? null,
        executionSnapshotJson: JSON.stringify(snapshot),
        updatedAt,
      },
    })
    if (updateResult.count !== 1) {
      throw new Error(
        `Runbook execution '${snapshot.executionId}' snapshot could not update its session row monotonically`,
      )
    }
  }

  async applyExecutionSnapshotEvent(
    resultId: string,
    input: ApplyExecutionSnapshotEventInput,
  ): Promise<ExecutionSnapshotEventOutcome> {
    const outcome = await this.inTransaction(async () => {
      const safeExecutionId = input.snapshot.executionId.replace(/'/g, "''")
      const safeEventId = input.eventId.replace(/'/g, "''")
      const existing = await this.db.$queryRawUnsafe<{ eventId: string }>(`
        SELECT "eventId"
        FROM "RunbookExecutionEventJournal"
        WHERE "executionId" = '${safeExecutionId}'
          AND "eventId" = '${safeEventId}'
        LIMIT 1
      `)
      if (existing.length > 0) {
        return 'duplicate'
      }

      const current = await this.getExecutionSnapshotByResultId(resultId)
      if (
        current === null ||
        current.snapshotVersion !== input.expectedSnapshotVersion ||
        (current.status !== 'running' && current.status !== input.snapshot.status)
      ) {
        return 'stale'
      }

      await this.persistExecutionSnapshot(resultId, input.snapshot)
      const safeResultId = resultId.replace(/'/g, "''")
      const safeAppliedAt = new Date().toISOString().replace(/'/g, "''")
      await this.recordExecutionSnapshotAudit({
        resultId,
        executionId: input.snapshot.executionId,
        eventId: input.eventId,
        expectedSnapshotVersion: input.expectedSnapshotVersion,
        acceptedSnapshotVersion: input.snapshot.snapshotVersion,
        status: input.snapshot.status,
        acceptedAt: safeAppliedAt,
      })
      await this.db.$executeRawUnsafe(`
        INSERT INTO "RunbookExecutionEventJournal" (
          "executionId", "eventId", "resultId", "expectedSnapshotVersion",
          "acceptedSnapshotVersion", "acceptedAt"
        ) VALUES (
          '${safeExecutionId}', '${safeEventId}', '${safeResultId}',
          ${String(input.expectedSnapshotVersion)}, ${String(input.snapshot.snapshotVersion)},
          '${safeAppliedAt}'
        )
      `)
      return 'accepted'
    })

    if (outcome === 'accepted') {
      // Verification is deliberately post-commit. A diagnostic mismatch must
      // never roll back a valid terminal row and its accepted event journal.
      await this.assertSessionRowMatchesSnapshot(resultId, input.snapshot)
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
    const execution = parseRowExecutionSnapshot(row)
    if (execution === null || row === null) {
      return null
    }

    const resultId = asString(row.id)
    if (resultId.length === 0) {
      return null
    }

    return { resultId, execution }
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
    const execution = parseRowExecutionSnapshot(row)
    if (execution === null || row === null) {
      return null
    }

    const resultId = asString(row.id)
    if (resultId.length === 0) {
      return null
    }

    return { resultId, execution }
  }

  async touchExecutionHeartbeat(
    executionId: string,
    ownerId: string,
    timestamp = new Date().toISOString(),
  ): Promise<void> {
    const safeExecutionId = executionId.replace(/'/g, "''")
    const safeOwnerId = ownerId.replace(/'/g, "''")
    const safeTimestamp = timestamp.replace(/'/g, "''")

    await this.db.$executeRawUnsafe(`
      INSERT INTO "RunbookExecutionControl" (
        "executionId",
        "ownerId",
        "heartbeatAt",
        "cancelRequestedAt",
        "completedAt",
        "createdAt",
        "updatedAt"
      ) VALUES (
        '${safeExecutionId}',
        '${safeOwnerId}',
        '${safeTimestamp}',
        NULL,
        NULL,
        '${safeTimestamp}',
        '${safeTimestamp}'
      )
      ON CONFLICT("executionId") DO UPDATE SET
        "ownerId" = excluded."ownerId",
        "heartbeatAt" = excluded."heartbeatAt",
        "updatedAt" = excluded."updatedAt"
    `)
  }

  async requestExecutionCancellation(
    executionId: string,
    requestedAt = new Date().toISOString(),
  ): Promise<boolean> {
    const safeExecutionId = executionId.replace(/'/g, "''")
    const safeRequestedAt = requestedAt.replace(/'/g, "''")
    const result = await this.db.$executeRawUnsafe(`
      UPDATE "RunbookExecutionControl"
      SET
        "cancelRequestedAt" = COALESCE("cancelRequestedAt", '${safeRequestedAt}'),
        "updatedAt" = '${safeRequestedAt}'
      WHERE "executionId" = '${safeExecutionId}'
        AND "completedAt" IS NULL
    `)

    return Number(result) > 0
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
    const safeExecutionId = executionId.replace(/'/g, "''")
    const safeOwnerId = ownerId.replace(/'/g, "''")
    const safeCompletedAt = completedAt.replace(/'/g, "''")

    await this.db.$executeRawUnsafe(`
      UPDATE "RunbookExecutionControl"
      SET
        "ownerId" = '${safeOwnerId}',
        "heartbeatAt" = '${safeCompletedAt}',
        "completedAt" = '${safeCompletedAt}',
        "updatedAt" = '${safeCompletedAt}'
      WHERE "executionId" = '${safeExecutionId}'
    `)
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

    for (const row of rows) {
      const session = runbookSessionRowSchema.parse(row)
      const resultId = asString(session.id)
      if (resultId.length === 0) continue
      const executionId = asString(session.executionId)

      // Startup recovery must never be fatal: a row this sweep cannot reconcile
      // is exactly the kind of row it exists to clean up, so report it and keep
      // going instead of aborting the sweep (and, at startup, the whole app).
      try {
        const persistedSnapshot = parseRowExecutionSnapshot(session)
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
          await this.markSessionInterrupted(resultId, session, completedAt)
          await this.recordStaleRecoveryAudit(resultId, executionId, completedAt)
          if (executionId.length > 0) {
            await this.completeExecutionControl(executionId, 'stale-recovery', completedAt)
          }
        })
        updatedCount += 1
      } catch (error) {
        options?.onRowError?.(error, { resultId, executionId })
      }
    }

    return updatedCount
  }

  private async findExecutionControlRow(
    executionId: string,
  ): Promise<ExecutionControlRow | null> {
    const safeExecutionId = executionId.replace(/'/g, "''")
    const rows = await this.db.$queryRawUnsafe<ExecutionControlRow>(`
      SELECT "heartbeatAt", "cancelRequestedAt", "completedAt"
      FROM "RunbookExecutionControl"
      WHERE "executionId" = '${safeExecutionId}'
      LIMIT 1
    `)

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
      (control.completedAt !== null && control.completedAt !== undefined)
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
    session: Record<string, unknown>,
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
    session: Record<string, unknown>,
    completedAt: string,
  ): Promise<void> {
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
    snapshot: RunbookExecutionRecord,
  ): Promise<void> {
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
    snapshot: RunbookExecutionRecord,
  ): Promise<void> {
    const row = await this.db.investigationSession.findUnique({
      where: { id: resultId },
    })
    const persistedSnapshot = parseRowExecutionSnapshot(row)
    const rowStatus = asString(row?.status)
    const rowCompletedAt = asIsoTimestamp(row?.completedAt)
    const expectedCompletedAt = asIsoTimestamp(snapshot.completedAt)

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
