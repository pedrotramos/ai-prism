// F5 (design-2-1 §4.4/§4.6): the per-user event outbox behind GET /api/events (migration 0062).
//
// A producer calls publishUserEvent INSIDE its own transaction (the outbox): the event commits or rolls back with the work it announces, and its seq (the
// per-user counter in user_event_heads, taken under the row lock) is in commit order. Payloads are ids and statuses only, never chat content or titles.
// The readers run as the user (RLS-direct, plus WHERE user_email = $1 as defence in depth); the poller's heads query goes through the definer function.
import { withTx } from './pool.ts'
import type { DbClient, Ident } from './pool.ts'
import { USER_EVENT_KINDS } from '../../shared/contracts/userEvents.ts'
import type { UserEventKind } from '../../shared/contracts/userEvents.ts'
import { USER_EVENTS_SWEEP_LOCK_KEY } from '../lockKeys.ts'
import { logger } from '../log.ts'

export type { UserEventKind }
export interface UserEventInput {
  kind: UserEventKind
  payload: Record<string, string | number | boolean | null>
}
export interface StoredUserEvent {
  seq: number
  kind: UserEventKind
  payload: Record<string, unknown>
  at: string
}
export interface UserEventsPage {
  events: StoredUserEvent[]
  head: number
  oldest: number | null
}

export const DEFAULT_REPLAY_LIMIT = 200
export const KEEP_PER_USER = 500
export const MAX_AGE_DAYS = 7
const KEY_RE = /^[A-Za-z][A-Za-z0-9_]{0,31}$/

/** Appends one event to `ownerEmail`'s stream, inside the caller's transaction. Resolves the new seq (0 with EVENTS_PUSH=0: nothing is written). Throws a RangeError on a bad kind or payload. */
export async function publishUserEvent(client: DbClient, ownerEmail: string, e: UserEventInput): Promise<number> {
  if (process.env.EVENTS_PUSH === '0') return 0
  if (!(USER_EVENT_KINDS as readonly string[]).includes(e.kind)) throw new RangeError(`user event kind ${String(e.kind)} is not in the contract`)
  if (!e.payload || typeof e.payload !== 'object' || Array.isArray(e.payload)) throw new RangeError('user event payload must be an object')
  for (const [k, v] of Object.entries(e.payload)) {
    if (!KEY_RE.test(k) || !(v === null || ['string', 'number', 'boolean'].includes(typeof v))) throw new RangeError(`user event payload: ${k} must be a scalar (ids and statuses only)`)
    if (typeof v === 'string' && v.length > 200) throw new RangeError(`user event payload: ${k} is too long`)
  }
  const head = await client.query(
    `INSERT INTO user_event_heads (user_email, last_seq) VALUES ($1, 1)
     ON CONFLICT (user_email) DO UPDATE SET last_seq = user_event_heads.last_seq + 1, updated_at = now()
     RETURNING last_seq::text AS seq`,
    [ownerEmail]
  )
  const seq = Number(head.rows[0].seq)
  await client.query(`INSERT INTO user_events (user_email, seq, kind, payload) VALUES ($1, $2::bigint, $3, $4::jsonb)`, [ownerEmail, seq, e.kind, JSON.stringify(e.payload)])
  return seq
}

/** The events after `afterSeq` (oldest first, at most `limit`), the user's head and the oldest retained seq. */
export async function readUserEventsTx(c: DbClient, email: string, afterSeq: number, limit: number = DEFAULT_REPLAY_LIMIT): Promise<UserEventsPage> {
  const after = Number.isSafeInteger(afterSeq) && afterSeq > 0 ? afterSeq : 0
  const lim = Math.min(Math.max(Math.trunc(limit) || DEFAULT_REPLAY_LIMIT, 1), 1000)
  const rows = await c.query(
    `SELECT seq::text AS seq, kind, payload, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at
       FROM user_events WHERE user_email = $1 AND seq > $2::bigint ORDER BY seq LIMIT $3`,
    [email, after, lim]
  )
  const ends = await c.query(`SELECT (SELECT last_seq::text FROM user_event_heads WHERE user_email = $1) AS head, (SELECT min(seq)::text FROM user_events WHERE user_email = $1) AS oldest`, [email])
  return {
    events: rows.rows.map((r) => ({ seq: Number(r.seq), kind: r.kind as UserEventKind, payload: r.payload as Record<string, unknown>, at: r.at as string })),
    head: ends.rows[0].head === null ? 0 : Number(ends.rows[0].head),
    oldest: ends.rows[0].oldest === null ? null : Number(ends.rows[0].oldest),
  }
}
export function readUserEvents(email: Ident, token: Ident, afterSeq: number, limit: number = DEFAULT_REPLAY_LIMIT): Promise<UserEventsPage> {
  return withTx(email, token, (c) => readUserEventsTx(c, String(email), afterSeq, limit)) as Promise<UserEventsPage>
}

/** The head seq of each e-mail asked (absent = no event ever), through ai_prism.aip_user_event_heads: seq numbers only, no content. */
export async function eventHeadsTx(c: DbClient, emails: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>()
  if (!emails.length) return out
  const r = await c.query(`SELECT user_email, last_seq::text AS seq FROM ai_prism.aip_user_event_heads($1::text[])`, [emails])
  for (const row of r.rows) out.set(row.user_email as string, Number(row.seq))
  return out
}
export function eventHeads(emails: string[]): Promise<Map<string, number>> {
  return withTx('', null, (c) => eventHeadsTx(c, emails)) as Promise<Map<string, number>>
}

/**
 * Retention (lazy maintenance, D52): rows older than `maxAgeDays`, then rows beyond the newest `keepPerUser` of each user. The caller is the maintenance
 * identity (no user, app.maintenance on). Resolves the number of rows deleted.
 */
export async function sweepUserEventsTx(c: DbClient, o: { keepPerUser?: number; maxAgeDays?: number } = {}): Promise<number> {
  const keep = o.keepPerUser ?? KEEP_PER_USER
  const days = o.maxAgeDays ?? MAX_AGE_DAYS
  const old = await c.query(`DELETE FROM user_events WHERE created_at < now() - ($1::int * interval '1 day')`, [days])
  const over = await c.query(
    `DELETE FROM user_events e USING (
       SELECT user_email, seq FROM (SELECT user_email, seq, row_number() OVER (PARTITION BY user_email ORDER BY seq DESC) AS rn FROM user_events) x WHERE rn > $1::int
     ) v WHERE e.user_email = v.user_email AND e.seq = v.seq`,
    [keep]
  )
  return (old.rowCount ?? 0) + (over.rowCount ?? 0)
}

/** The sweep as the maintenance identity, under its own advisory lock (one instance sweeps; the others skip). */
export async function sweepUserEvents(): Promise<number> {
  return withTx('', null, async (c: DbClient) => {
    await c.query(`SELECT set_config('app.maintenance', 'on', true)`)
    const lock = await c.query(`SELECT pg_try_advisory_xact_lock($1) AS ok`, [USER_EVENTS_SWEEP_LOCK_KEY])
    if (!lock.rows[0].ok) return 0
    return sweepUserEventsTx(c)
  }) as Promise<number>
}

/**
 * What a PRODUCER calls inside its transaction: publishUserEvent behind a SAVEPOINT, so an event that cannot be written never fails (or aborts) the work it
 * announces: the event is a courtesy, the run's outcome is not. Resolves true when the event was written.
 */
export async function publishUserEventSafe(client: DbClient, ownerEmail: string, e: UserEventInput): Promise<boolean> {
  if (process.env.EVENTS_PUSH === '0') return false
  await client.query('SAVEPOINT user_event')
  try {
    await publishUserEvent(client, ownerEmail, e)
    await client.query('RELEASE SAVEPOINT user_event')
    return true
  } catch (err) {
    await client.query('ROLLBACK TO SAVEPOINT user_event')
    logger.warn('user event not published', { code: (err as { code?: string }).code ?? 'publish_failed', kind: e.kind })
    return false
  }
}

// The producer's post-commit poke. The db layer does not import the hub (the hub imports this file): the hub's module registers itself here.
type CommitListener = (email: string) => void
let commitListener: CommitListener | null = null
export function onUserEventCommitted(fn: CommitListener | null): void {
  commitListener = fn
}
/** Producers call this after their transaction resolved (commit). Never throws. */
export function userEventCommitted(email: string): void {
  try {
    commitListener?.(email)
  } catch {
    // the poke is an optimisation: the poller delivers it anyway
  }
}
