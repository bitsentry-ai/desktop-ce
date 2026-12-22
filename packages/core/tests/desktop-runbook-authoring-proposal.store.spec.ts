import { describe, expect, it } from 'vitest'
import { createRunbookCreationProposal } from '../src/features/runbooks/authoring'
import type { DbRow, FindManyArgs, UpsertArgs } from '../src/features/desktop/desktop-database-client'
import { SqliteRunbookAuthoringProposalStore } from '../src/features/runbooks/desktop-runbook-authoring-proposal.store'

describe('SqliteRunbookAuthoringProposalStore', () => {
  it('persists and reloads artifact lineage for an incident', async () => {
    const proposal = createRunbookCreationProposal({
      id: 'proposal-v2',
      artifactId: 'artifact-1',
      artifactVersion: 2,
      parentProposalId: 'proposal-v1',
      incidentThreadId: 'incident-1',
      prompt: 'Add readiness checks.',
      draftRunbook: {
        title: 'API health',
        description: 'Check API health.',
        actions: [{
          id: 'health',
          type: 'http',
          title: 'Check health',
          url: 'https://example.test/health',
          method: 'GET',
        }],
      },
    })
    const rows: DbRow[] = []
    const delegate = {
      findMany: async ({ where }: FindManyArgs) => rows.filter((row) => row.incidentThreadId === where?.incidentThreadId),
      upsert: async ({ create }: UpsertArgs) => {
        rows.push(create)
        return create
      },
    }
    const store = new SqliteRunbookAuthoringProposalStore({
      runbookAuthoringProposal: delegate,
    })

    await store.save(proposal)
    const restored = await store.list('incident-1')

    expect(restored).toMatchObject([{
      id: 'proposal-v2',
      artifactId: 'artifact-1',
      artifactVersion: 2,
      parentProposalId: 'proposal-v1',
    }])
    await expect(store.list('incident-2')).resolves.toEqual([])
  })
})
