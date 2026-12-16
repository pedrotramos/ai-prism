// The database side of the token key ring's rotation (sched-g-t1, design-schedules-jobs.md §15.15.4; migration 0056_schedule_token_keys): the key METADATA (ids and times,
// never key material), and the KeyRotationStore the leader runs in. Inside the leader's transaction (server/db/agentScheduler.ts withKeyRotationLeader) the
// identity is the scheduler's: it reads and writes schedule_token_keys and reads schedules (to know which owners to look at). A grant row is reached
// per owner, in its own transaction as that owner (the pattern of mint), so schedule_grants keeps its single owner-only policy.
import type { DbClient } from './pool.ts'
import { withTx } from './pool.ts'
import { withKeyRotationLeader } from './agentScheduler.ts'
import { expireGrantOfKey, ownerCarriesKey } from './scheduleGrants.ts'
import type { KeyRotationStore, KeyRotationTx } from '../scheduler/keyRotation.ts'

export interface KeyMeta {
  id: string
  createdAt: Date
  retiredAt: Date | null
}

export async function listKeyMeta(c: DbClient): Promise<KeyMeta[]> {
  const r = await c.query(`SELECT key_id, created_at, retired_at FROM schedule_token_keys ORDER BY key_id`)
  return r.rows.map((x: { key_id: string; created_at: Date; retired_at: Date | null }) => ({ id: x.key_id, createdAt: new Date(x.created_at), retiredAt: x.retired_at ? new Date(x.retired_at) : null }))
}

/** Records a key the leader created (or found): a second record of the same id changes nothing. */
export async function recordKeyCreated(c: DbClient, id: string, at: Date): Promise<void> {
  await c.query(`INSERT INTO schedule_token_keys (key_id, created_at) VALUES ($1, $2::timestamptz) ON CONFLICT (key_id) DO NOTHING`, [id, at.toISOString()])
}

export async function recordKeyRetired(c: DbClient, id: string, at: Date): Promise<void> {
  await c.query(`UPDATE schedule_token_keys SET retired_at = GREATEST($2::timestamptz, created_at) WHERE key_id = $1 AND retired_at IS NULL`, [id, at.toISOString()])
}

/** Every owner that has a schedule, in any status (the scheduler identity's read policy on schedules): the owners whose grants the rotation looks at. */
export async function listScheduleOwners(c: DbClient): Promise<string[]> {
  const r = await c.query(`SELECT DISTINCT owner_email FROM schedules ORDER BY owner_email`)
  return r.rows.map((x: { owner_email: string }) => x.owner_email)
}

export function createPgKeyRotationStore(): KeyRotationStore {
  return {
    lead: <T>(fn: (tx: KeyRotationTx) => Promise<T>) =>
      withKeyRotationLeader<T>(async (c) => {
        const tx: KeyRotationTx = {
          keys: () => listKeyMeta(c),
          recordCreated: (id, at) => recordKeyCreated(c, id, at),
          recordRetired: (id, at) => recordKeyRetired(c, id, at),
          async ownersCarrying(id) {
            const out: string[] = []
            for (const owner of await listScheduleOwners(c)) if (await withTx(owner, null, (oc) => ownerCarriesKey(oc, owner, id))) out.push(owner)
            return out
          },
          async expireGrants(owners, id) {
            let n = 0
            for (const owner of owners) if (await withTx(owner, null, (oc) => expireGrantOfKey(oc, owner, id))) n++
            return n
          }
        }
        return fn(tx)
      })
  }
}
