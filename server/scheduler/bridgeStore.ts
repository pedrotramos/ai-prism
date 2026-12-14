// The caller's bridge registration (schedule_bridges, design-schedules-jobs.md 5.3): one row per owner. Every statement names the
// caller and runs under row-level security (owner `ALL`), so a user can never read or write another's. Written against the shape
// of 5.3 (T1 creates the table); the route talks to a BridgeStore so the tests do not need it.
import { withTx } from '../db/pool.ts'
import type { DbClient, Ident } from '../db/pool.ts'
import type { BridgeCode } from './bridgeVerify.ts'

export interface BridgeRow {
  jobId: number
  scriptVersion: number
  state: 'active' | 'broken'
  code: BridgeCode | null
  verifiedAt: Date
  registeredAt: Date
}
export interface BridgePatch {
  state: 'active' | 'broken'
  code: BridgeCode | null
  verifiedAt: Date
}
export interface BridgeStore {
  read(email: Ident, token: Ident): Promise<BridgeRow | null>
  upsert(email: Ident, token: Ident, row: BridgeRow): Promise<void>
  touch(email: Ident, token: Ident, patch: BridgePatch): Promise<void>
  /** true when a row was removed */
  remove(email: Ident, token: Ident): Promise<boolean>
}

export const READ_BRIDGE_SQL = `SELECT job_id, script_version, state, code, verified_at, registered_at FROM schedule_bridges WHERE owner_email = $1`
export const UPSERT_BRIDGE_SQL = `INSERT INTO schedule_bridges (owner_email, job_id, script_version, state, code, verified_at, registered_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (owner_email) DO UPDATE SET job_id = EXCLUDED.job_id, script_version = EXCLUDED.script_version, state = EXCLUDED.state,
           code = EXCLUDED.code, verified_at = EXCLUDED.verified_at, registered_at = EXCLUDED.registered_at`
export const TOUCH_BRIDGE_SQL = `UPDATE schedule_bridges SET state = $2, code = $3, verified_at = $4 WHERE owner_email = $1`
export const REMOVE_BRIDGE_SQL = `DELETE FROM schedule_bridges WHERE owner_email = $1 RETURNING owner_email`

export const pgBridgeStore: BridgeStore = {
  async read(email, token) {
    return withTx(email, token, async (c: DbClient) => {
      const r = await c.query(READ_BRIDGE_SQL, [email])
      if (!r.rows.length) return null
      const x = r.rows[0]
      return {
        jobId: Number(x.job_id),
        scriptVersion: Number(x.script_version),
        state: x.state,
        code: x.code ?? null,
        verifiedAt: new Date(x.verified_at),
        registeredAt: new Date(x.registered_at),
      } satisfies BridgeRow
    }) as Promise<BridgeRow | null>
  },
  async upsert(email, token, row) {
    await withTx(email, token, (c: DbClient) =>
      c.query(UPSERT_BRIDGE_SQL, [email, row.jobId, row.scriptVersion, row.state, row.code, row.verifiedAt.toISOString(), row.registeredAt.toISOString()])
    )
  },
  async touch(email, token, patch) {
    await withTx(email, token, (c: DbClient) => c.query(TOUCH_BRIDGE_SQL, [email, patch.state, patch.code, patch.verifiedAt.toISOString()]))
  },
  async remove(email, token) {
    return withTx(email, token, async (c: DbClient) => (await c.query(REMOVE_BRIDGE_SQL, [email])).rows.length > 0) as Promise<boolean>
  },
}
