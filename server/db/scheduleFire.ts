// The fire claim (sched-t3, design-schedules-jobs.md 5.4, 14.1): the owner's grant fires a claimed dispatch in the app, and its runs start. Everything here runs
// AS THE OWNER (RLS: owner_email = the caller, FORCE on) and every statement also names the owner, so another user's dispatch is indistinguishable from none.
//
// ONE transaction decides: the dispatch row is locked, its state read, and for a `dispatched` one in its window the dispatch moves to `fired` and its runs to
// `running`; the text of each run is read in the same transaction (schedule_contents is owner-only). A second fire sees `fired` and starts nothing.
import { withTx } from './pool.ts'
import type { DbClient } from './pool.ts'

export interface FiredRun {
  runId: string
  scheduleId: string
  name: string
  prompt: string
  language: 'pt' | 'en' | 'es' | null
  /** the schedule's own model, or null: the turn then takes the default exactly as a chat with no model does */
  model: string | null
  tools: string[]
}
export type FireClaim = { kind: 'started'; runs: FiredRun[] } | { kind: 'already' } | { kind: 'not_found' } | { kind: 'not_dispatched' } | { kind: 'gone' }

export interface FireOptions {
  /** a dispatch older than this is expired (the watchdog's 30 minutes) */
  windowMs: number
  /**
   * The offline grant's in-process fire (sched-g-t4): the dispatch is still `claimed` (nothing marks a dispatch dispatched any more) and its runs `claimed`. It
   * fires from there in the SAME transaction that reads the text, so a slot costs one owner-side call. Without it the dispatch must be `dispatched` (no caller does
   * that since the jobs-based path was retired; it stays for the tests of the state machine).
   */
  fromClaimed?: boolean
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export async function claimFire(ownerEmail: string, token: string, dispatchId: string, o: FireOptions): Promise<FireClaim> {
  if (typeof dispatchId !== 'string' || !UUID_RE.test(dispatchId)) return { kind: 'not_found' }
  return withTx(ownerEmail, token, async (c: DbClient): Promise<FireClaim> => {
    const d = (
      await c.query(
        `SELECT status, (dispatched_at IS NOT NULL AND dispatched_at < now() - make_interval(secs => $3::double precision / 1000)) AS late
           FROM schedule_dispatches WHERE id = $1::uuid AND owner_email = $2 FOR UPDATE`,
        [dispatchId, ownerEmail, o.windowMs]
      )
    ).rows[0]
    if (!d) return { kind: 'not_found' }
    if (d.status === 'fired') return { kind: 'already' }
    const from = o.fromClaimed === true ? 'claimed' : 'dispatched'
    if (d.status === 'claimed' && from !== 'claimed') return { kind: 'not_dispatched' }
    if (d.status !== from || d.late) return { kind: 'gone' }

    const moved = (await c.query(`UPDATE schedule_runs r SET status = 'running', fired_at = now()
        WHERE r.dispatch_id = $1::uuid AND r.owner_email = $2 AND r.status = $3::text
          AND EXISTS (SELECT 1 FROM schedules s WHERE s.id = r.schedule_id AND s.owner_email = r.owner_email AND s.status = 'active')
        RETURNING r.id::text AS id, r.schedule_id::text AS schedule_id`, [dispatchId, ownerEmail, from])).rows
    // a run whose schedule was paused or deleted since the claim does not run: it is skipped (a deleted one is already gone with its schedule)
    await c.query(`UPDATE schedule_runs SET status = 'skipped', error_code = 'schedule_paused', finished_at = now() WHERE dispatch_id = $1::uuid AND owner_email = $2 AND status = $3::text`, [dispatchId, ownerEmail, from])
    if (!moved.length) {
      await c.query(`UPDATE schedule_dispatches SET status = 'expired' WHERE id = $1::uuid AND owner_email = $2`, [dispatchId, ownerEmail])
      return { kind: 'gone' }
    }
    await c.query(`UPDATE schedule_dispatches SET status = 'fired', fired_at = now() WHERE id = $1::uuid AND owner_email = $2`, [dispatchId, ownerEmail])
    const text = (
      await c.query(
        `SELECT s.id::text AS schedule_id, s.model, s.tools, k.name, k.prompt, k.language
           FROM schedules s JOIN schedule_contents k ON k.schedule_id = s.id AND k.owner_email = s.owner_email
          WHERE s.owner_email = $1 AND s.id = ANY($2::bigint[])`,
        [ownerEmail, moved.map((m) => m.schedule_id)]
      )
    ).rows
    const by = new Map<string, Record<string, any>>(text.map((t) => [t.schedule_id, t]))
    const runs: FiredRun[] = []
    for (const m of moved) {
      const t = by.get(m.schedule_id)
      if (!t) {
        // never invent a prompt: a run with no text fails at once (the cascade makes this unreachable in practice)
        await c.query(`UPDATE schedule_runs SET status = 'failed', error_code = 'content_missing', finished_at = now() WHERE id = $1::uuid AND owner_email = $2`, [m.id, ownerEmail])
        continue
      }
      runs.push({ runId: m.id, scheduleId: m.schedule_id, name: t.name, prompt: t.prompt, language: t.language ?? null, model: t.model ?? null, tools: t.tools ?? [] })
    }
    return { kind: 'started', runs }
  }) as Promise<FireClaim>
}
