import type { RunbookAuthoringProposal } from './authoring'
import { sealLoginsIn, type RunbookSecretVault } from './runbook-secrets'
import type { DbRow, FindManyArgs, UpsertArgs } from '../desktop/desktop-database-client'

interface ProposalDelegate {
  findMany(args: FindManyArgs): Promise<DbRow[]>
  upsert(args: UpsertArgs): Promise<DbRow>
}

export interface RunbookAuthoringProposalPersistence {
  list(incidentThreadId: string): Promise<RunbookAuthoringProposal[]>
  save(proposal: RunbookAuthoringProposal): Promise<void>
}

function parseProposal(row: DbRow): RunbookAuthoringProposal {
  if (typeof row.proposalJson !== 'string') {
    throw new Error('Stored runbook authoring proposal is invalid.')
  }
  const parsed = JSON.parse(row.proposalJson) as RunbookAuthoringProposal
  return {
    ...parsed,
    artifactId: parsed.artifactId ?? parsed.id,
    artifactVersion: parsed.artifactVersion ?? 1,
  }
}

export class SqliteRunbookAuthoringProposalStore
implements RunbookAuthoringProposalPersistence {
  constructor(private readonly db: { runbookAuthoringProposal: ProposalDelegate; secretVault?: RunbookSecretVault }) {}

  async list(incidentThreadId: string): Promise<RunbookAuthoringProposal[]> {
    const rows = await this.db.runbookAuthoringProposal.findMany({
      where: { incidentThreadId },
      orderBy: { artifactVersion: 'asc' },
    })
    return rows.map(parseProposal)
  }

  async save(proposal: RunbookAuthoringProposal): Promise<void> {
    if (proposal.incidentThreadId === undefined || proposal.incidentThreadId.length === 0) {
      return
    }
    const artifactId = proposal.artifactId ?? proposal.id
    const artifactVersion = proposal.artifactVersion ?? 1
    const proposalJson = await sealLoginsIn(this.db.secretVault, JSON.stringify({ ...proposal, artifactId, artifactVersion }))
    await this.db.runbookAuthoringProposal.upsert({
      where: { id: proposal.id },
      create: {
        id: proposal.id,
        incidentThreadId: proposal.incidentThreadId,
        artifactId,
        artifactVersion,
        proposalJson,
        createdAt: proposal.createdAt,
        updatedAt: proposal.updatedAt,
      },
      update: {
        incidentThreadId: proposal.incidentThreadId,
        artifactId,
        artifactVersion,
        proposalJson,
        updatedAt: proposal.updatedAt,
      },
    })
  }
}
