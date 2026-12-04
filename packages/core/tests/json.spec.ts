import { describe, expect, expectTypeOf, it } from 'vitest'
import { executionSnapshotSchema, runbookWorkerSnapshotUpdateRequestSchema } from '../src/features/runbooks/runbooks.schemas'
import { jsonInputObjectSchema, jsonObjectSchema, type JsonObject, type JsonValue } from '../src/shared/json'

describe('JSON object validation', () => {
  it('preserves own __proto__ fields and object identity', () => {
    const finding = { provenance: Object.fromEntries([["__proto__", "wazuh"]]) }
    expect(jsonObjectSchema.parse(finding)).toBe(finding)
    expectTypeOf<JsonObject[string]>().toEqualTypeOf<JsonValue>()
  })

  it('accepts deeply nested provenance', () => {
    let finding: JsonObject = {}
    for (let depth = 0; depth < 10000; depth++) finding = { source: finding }
    expect(jsonObjectSchema.safeParse(finding).success).toBe(true)
  })

  it('accepts shared children and rejects cycles', () => {
    const child: JsonObject = { id: 1 }
    const root = { left: child, right: child }
    expect(jsonObjectSchema.parse(root)).toBe(root)
    child.parent = root
    expect(jsonObjectSchema.safeParse(root).success).toBe(false)
  })

  it('allows undefined only in object properties of in-memory snapshots', () => {
    const input = { headers: [{ value: undefined }], bodyTemplate: undefined }
    const step = { actionId: 'http-1', order: 0, type: 'http', title: 'Fetch', status: 'running', input }
    const snapshot = {
      executionId: 'execution-1', runbookId: 'runbook-1', runbookTitle: 'Check HTTP',
      status: 'running', startedAt: '2026-01-01T00:00:00Z', source: 'manual', steps: [step],
    }
    expect(executionSnapshotSchema.parse(snapshot).steps[0].input).toBe(input)
    const callback = { snapshot, runtimeId: 'worker', claimToken: 'token' }
    expect(runbookWorkerSnapshotUpdateRequestSchema.safeParse(callback).success).toBe(false)
    const parsed = runbookWorkerSnapshotUpdateRequestSchema.parse(JSON.parse(JSON.stringify(callback)))
    expect(parsed.snapshot.steps[0].input).toEqual({ headers: [{}] })
    expect(jsonObjectSchema.safeParse(input).success).toBe(false)
    expect(jsonInputObjectSchema.safeParse({ headers: [undefined] }).success).toBe(false)
  })
})
