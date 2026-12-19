// The database side of the token key ring's rotation (sched-g-t1, design-schedules-jobs.md §15.15.4; migration 0056_schedule_token_keys): the key METADATA (ids and times,
// never key material), and the KeyRotationStore the leader runs in. Inside the leader's transaction (server/db/agentScheduler.ts withKeyRotationLeader) the
// identity is the scheduler's: it reads and writes schedule_token_keys and asks aip_sched_key_carriers which owners still carry a key. A grant row is changed
// per owner, in its own transaction as that owner (the pattern of mint); no ordinary statement of the scheduler reads schedule_grants.
import type { DbClient } from './pool.ts'
import { withTx } from './pool.ts'
import { withKeyRotationLeader } from './agentScheduler.ts'
import { expireGrantOfKey } from './scheduleGrants.ts'
import type { KeyRotationStore, KeyRotationTx } from '../domains/schedules/keyRotation.ts'
import type { KeyBackend } from '../keyStores.ts'

export interface KeyMeta {
  id: string
  createdAt: Date
  retiredAt: Date | null
  backend: KeyBackend
  /** where the key is stored (migration 0057); null = a UC key from before 0057 (its name is derived from the location) */
  storeRef: string | null
}

export async function listKeyMeta(c: DbClient): Promise<KeyMeta[]> {
  const r = await c.query(`SELECT key_id, created_at, retired_at, backend, store_ref FROM schedule_token_keys ORDER BY substring(key_id from 2)::int`)
  return r.rows.map((x: { key_id: string; created_at: Date; retired_at: Date | null; backend: KeyBackend; store_ref: string | null }) => ({
    id: x.key_id,
    createdAt: new Date(x.created_at),
    retiredAt: x.retired_at ? new Date(x.retired_at) : null,
    backend: x.backend,
    storeRef: x.store_ref
  }))
}

/**
 * Records a key the leader created (or found) with the backend and address it lives at. A second record of the same id changes NOTHING and returns the WINNER's
 * backend and ref: a leader that lost the race (its put landed after another leader recorded its own name) sees that the row does not name its key, and deletes its own
 * write. A UC row with no ref reads as the ref the caller derived for the same location.
 */
export async function recordKeyCreated(c: DbClient, id: string, at: Date, where: { backend: KeyBackend; ref: string }): Promise<{ backend: KeyBackend; ref: string }> {
  await c.query(`INSERT INTO schedule_token_keys (key_id, created_at, backend, store_ref) VALUES ($1, $2::timestamptz, $3, $4) ON CONFLICT (key_id) DO NOTHING`, [id, at.toISOString(), where.backend, where.ref])
  const r = await c.query(`SELECT backend, store_ref FROM schedule_token_keys WHERE key_id = $1`, [id])
  const row = r.rows[0] as { backend: KeyBackend; store_ref: string | null } | undefined
  if (!row) throw new Error('the key row vanished')
  return { backend: row.backend, ref: row.store_ref ?? where.ref }
}

/** Backfills the ref of a row from before 0057 (only a NULL ref is ever filled: a recorded address is never replaced). */
export async function setKeyRef(c: DbClient, id: string, ref: string): Promise<void> {
  await c.query(`UPDATE schedule_token_keys SET store_ref = $2 WHERE key_id = $1 AND store_ref IS NULL AND backend = 'uc'`, [id, ref])
}

export interface KeyRefRow {
  id: string
  backend: KeyBackend
  ref: string | null
  /** the row is not retired: the key may still encrypt (the highest live key is the primary) */
  live: boolean
}

/** aip_token_key_refs (migration 0057): every key's backend, address and liveness, for ANY identity (the provider runs with none). Addresses, never key material. */
export async function listKeyRefs(): Promise<KeyRefRow[]> {
  return withTx('', null, async (c) => {
    const r = await c.query(`SELECT key_id, backend, store_ref, live FROM aip_token_key_refs()`)
    return r.rows.map((x: { key_id: string; backend: KeyBackend; store_ref: string | null; live: boolean }) => ({ id: x.key_id, backend: x.backend, ref: x.store_ref, live: x.live === true }))
  })
}

/**
 * CLOSES THE FENCE of a key: retired_at. The UPDATE needs the row lock, so it waits for every seal in flight (each holds FOR SHARE until it commits); once it commits no
 * later seal passes aip_token_key_fence. It runs in a savepoint with a lock_timeout: a seal that is slow keeps the key open, the answer is 'busy', the leader's
 * transaction is still usable, and nothing is deleted this tick. Closing a closed fence is a no-op ('closed').
 */
export async function closeKeyFence(c: DbClient, id: string, at: Date, lockTimeoutMs: number): Promise<'closed' | 'busy'> {
  await c.query('SAVEPOINT aistk_close_fence')
  try {
    await c.query(`SELECT set_config('lock_timeout', $1, true)`, [`${Math.max(1, Math.floor(lockTimeoutMs))}ms`])
    await c.query(`UPDATE schedule_token_keys SET retired_at = GREATEST($2::timestamptz, created_at) WHERE key_id = $1 AND retired_at IS NULL`, [id, at.toISOString()])
    await c.query(`SELECT set_config('lock_timeout', '0', true)`)
    await c.query('RELEASE SAVEPOINT aistk_close_fence')
    return 'closed'
  } catch (e) {
    if ((e as { code?: string }).code !== '55P03') throw e // lock_not_available: a seal holds the key
    await c.query('ROLLBACK TO SAVEPOINT aistk_close_fence')
    await c.query(`SELECT set_config('lock_timeout', '0', true)`)
    return 'busy'
  }
}

/** The ids of the live keys (aip_token_keys_live): the provider's source for which key may encrypt. Any identity, no user needed. */
export async function liveKeyIds(): Promise<Set<string>> {
  return withTx('', null, async (c) => new Set((await c.query(`SELECT key_id FROM aip_token_keys_live()`)).rows.map((x: { key_id: string }) => x.key_id)))
}

/**
 * The owners whose ACTIVE grant is sealed with this key: aip_sched_key_carriers, a definer function under the scheduler identity that returns e-mails only. It finds
 * a grant whether or not its owner has a schedule, and it RAISES for any other identity, so a failure here is an error and a key is never deleted on an empty guess.
 */
export async function listKeyCarriers(c: DbClient, keyId: string): Promise<string[]> {
  const r = await c.query(`SELECT owner_email FROM aip_sched_key_carriers($1)`, [keyId])
  return r.rows.map((x: { owner_email: string }) => x.owner_email)
}

export function createPgKeyRotationStore(o: { lockTimeoutMs?: number } = {}): KeyRotationStore {
  const lockTimeoutMs = o.lockTimeoutMs ?? 5000
  return {
    lead: <T>(fn: (tx: KeyRotationTx) => Promise<T>) =>
      withKeyRotationLeader<T>(async (c) => {
        const tx: KeyRotationTx = {
          keys: () => listKeyMeta(c),
          recordCreated: (id, at, where) => recordKeyCreated(c, id, at, where),
          setRef: (id, ref) => setKeyRef(c, id, ref),
          closeFence: (id, at) => closeKeyFence(c, id, at, lockTimeoutMs),
          ownersCarrying: (id) => listKeyCarriers(c, id),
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
