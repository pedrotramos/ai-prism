// The in-flight marker of the offline grant (sched-g-t2, design-schedules-jobs.md §15.19.3): schedule_grants.refresh_started_at, set BEFORE a refresh token is presented
// and cleared by the write that saves its successor (db/scheduleGrants.ts rotateRefreshToken / invalidateGrant). It is what keeps two holders (two replicas, a lost
// lock) from presenting the same single-use token: the platform revokes the whole token family on reuse (live Q-k), so a double presentation costs the user the grant.
//
// Every statement is a compare-and-set on the grant's `version`, in the owner's identity (owner-only RLS), and carries no token and no key.
import type { DbClient } from './pool.ts'

export interface RefreshClaim {
  /** true: this holder may present the token now (no marker, or a stale one) */
  claimed: boolean
  /** true when the marker it replaced was NOT null: a holder started and never finished (a crash, a lost connection), so the token's fate is unknown */
  stale: boolean
}

/**
 * Takes the marker for the grant at `expectedVersion`, only if there is none or it is older than `windowSeconds` (the previous holder had its chance to persist).
 * Zero rows (the version moved, the grant is not active, or a fresh marker is held) is `claimed: false`: the caller presents NOTHING.
 */
export async function claimRefresh(c: DbClient, owner: string, expectedVersion: number, windowSeconds: number): Promise<RefreshClaim> {
  const r = await c.query(
    `WITH old AS (
       SELECT refresh_started_at FROM schedule_grants WHERE owner_email = $1 AND version = $2 AND state = 'active' FOR UPDATE
     ), upd AS (
       UPDATE schedule_grants g SET refresh_started_at = now()
         FROM old WHERE g.owner_email = $1 AND g.version = $2 AND g.state = 'active'
          AND (old.refresh_started_at IS NULL OR old.refresh_started_at < now() - make_interval(secs => $3::double precision))
       RETURNING 1
     )
     SELECT (SELECT count(*) FROM upd)::int AS n, (SELECT refresh_started_at IS NOT NULL FROM old) AS had`,
    [String(owner).trim().toLowerCase(), expectedVersion, windowSeconds]
  )
  const row = r.rows[0]
  const claimed = Number(row?.n) === 1
  return { claimed, stale: claimed && row?.had === true }
}

/** Clears the marker when the platform REFUSED the client (the token was not spent): the grant is usable again at once. A no-op if the version moved. */
export async function releaseRefresh(c: DbClient, owner: string, expectedVersion: number): Promise<void> {
  await c.query(`UPDATE schedule_grants SET refresh_started_at = NULL WHERE owner_email = $1 AND version = $2 AND state = 'active'`, [String(owner).trim().toLowerCase(), expectedVersion])
}
