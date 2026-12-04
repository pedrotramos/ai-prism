// Owner-run backfill of artifact versions (versioning-v7). RED stub: the implementation lands in the next commit.
import type { DbClient } from './pool.ts'

export type BackfillMode = 'dry-run' | 'apply' | 'undo'
export type BackfillReport = Record<string, number | string>

export async function backfillArtifactVersions(_c: DbClient, _opts: { mode?: BackfillMode; owner?: string; log?: { log: (...a: unknown[]) => void } } = {}): Promise<BackfillReport> {
  throw new Error('not implemented')
}
