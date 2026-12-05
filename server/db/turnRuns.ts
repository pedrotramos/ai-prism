// The storage of a DETACHED turn (migration 0039, design-runner.md §4.2/§4.3): turn_runs (one running run per chat, a lease, a cancel request)
// and turn_events (the replayable event stream, in batches). No route and no runner use it yet (runner-t2).
//
// Every function takes the owner's e-mail and token and runs under row-level security as that owner (withTx sets app.user_email), and every
// statement ALSO names `owner_email` (defence in depth): no function reads or writes across owners. The user's token is never stored.
//
// Time is injectable: `now` (a Date, default the database's now()) is the `$now` of the lease arithmetic, so tests never sleep and the lease is
// always computed on ONE clock (the database's, in production).
//
// Each function comes twice: `fooTx(c, owner, ...)` runs on a client already inside an identity transaction (the unit the tests use, and how a
// caller composes several steps atomically) and `foo(owner, token, ...)` opens that transaction with withTx.
import { withTx } from './pool.ts'
import type { DbClient, Ident } from './pool.ts'

export type TurnRoute = 'chat' | 'continue' | 'regenerate' | 'schedule'
export type TurnRunStatus = 'running' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted'
export type TurnFinalStatus = Exclude<TurnRunStatus, 'running'>
/** The existing event payloads, unchanged. */
export interface TurnEvent {
  type: string
  [k: string]: unknown
}
export interface SeqEvent {
  seq: number
  event: TurnEvent
}
export interface TurnBatch {
  seqFrom: number
  seqTo: number
  events: TurnEvent[]
}
type Now = Date | string | number | undefined
type SessionId = string | number

export const TURN_ROUTES: readonly TurnRoute[] = Object.freeze(['chat', 'continue', 'regenerate', 'schedule'])
export const TURN_FINAL_STATUSES: readonly TurnFinalStatus[] = Object.freeze(['succeeded', 'failed', 'cancelled', 'interrupted'])
/** The code a run gets when its lease lapses (recoverExpired). */
export const TURN_INTERRUPTED_CODE = 'turn_interrupted'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID_RE.test(v)

/** `$now` for SQL: null (= the database's now()) or an ISO instant. */
function nowParam(now: Now): string | null {
  if (now === undefined || now === null) return null
  const d = now instanceof Date ? now : new Date(now)
  if (Number.isNaN(d.getTime())) throw new RangeError('now is not a valid instant')
  return d.toISOString()
}
function leaseSecs(leaseMs: number): number {
  if (!Number.isFinite(leaseMs) || leaseMs <= 0) throw new RangeError('leaseMs must be a positive number')
  return leaseMs / 1000
}

// ---- recoverExpired --------------------------------------------------------------------------------------------------

/**
 * Moves a `running` run whose lease lapsed (lease_expires_at < $now) to `interrupted` (error_code turn_interrupted). Scoped to a chat and/or a run;
 * with neither, every run of this owner. Its events stay readable. Returns how many runs moved. Never re-runs anything.
 */
export async function recoverExpiredTx(c: DbClient, ownerEmail: string, scope: { sessionId?: SessionId; runId?: string; now?: Now } = {}): Promise<number> {
  if (scope.runId !== undefined && !isUuid(scope.runId)) return 0
  const r = await c.query(
    `UPDATE turn_runs SET status = 'interrupted', error_code = '${TURN_INTERRUPTED_CODE}', finished_at = COALESCE($4::timestamptz, now())
      WHERE owner_email = $1 AND status = 'running' AND lease_expires_at < COALESCE($4::timestamptz, now())
        AND ($2::bigint IS NULL OR session_id = $2::bigint) AND ($3::uuid IS NULL OR id = $3::uuid)`,
    [ownerEmail, scope.sessionId ?? null, scope.runId ?? null, nowParam(scope.now)]
  )
  return r.rowCount ?? 0
}
export function recoverExpired(ownerEmail: Ident, token: Ident, scope: { sessionId?: SessionId; runId?: string; now?: Now } = {}): Promise<number> {
  return withTx(ownerEmail, token, (c) => recoverExpiredTx(c, String(ownerEmail), scope)) as Promise<number>
}

// ---- createTurnRun ---------------------------------------------------------------------------------------------------

export interface CreateTurnRunInput {
  sessionId: SessionId
  route: TurnRoute
  runAs: 'user' | 'app_sp'
  /** the process that holds the run; every later write is guarded by it */
  instanceId: string
  leaseMs: number
  now?: Now
}

/**
 * Opens a run for the chat. An expired lease of the chat is recovered FIRST, in the same transaction, so a crashed run never blocks the next turn.
 * 'busy' = the partial unique index (one running run per chat) rejected the insert: a live run holds the chat (in this or another process).
 * The caller must be able to see the chat (the policy's WITH CHECK), otherwise the insert is refused by row-level security.
 */
export async function createTurnRunTx(c: DbClient, ownerEmail: string, i: CreateTurnRunInput): Promise<{ runId: string } | 'busy'> {
  if (!TURN_ROUTES.includes(i.route)) throw new RangeError(`unknown route ${String(i.route)}`)
  const secs = leaseSecs(i.leaseMs)
  await recoverExpiredTx(c, ownerEmail, { sessionId: i.sessionId, now: i.now })
  const r = await c.query(
    `INSERT INTO turn_runs (owner_email, session_id, route, run_as, instance_id, started_at, lease_expires_at)
     VALUES ($1, $2::bigint, $3, $4, $5, COALESCE($6::timestamptz, now()), COALESCE($6::timestamptz, now()) + make_interval(secs => $7::double precision))
     ON CONFLICT (session_id) WHERE status = 'running' DO NOTHING
     RETURNING id`,
    [ownerEmail, i.sessionId, i.route, i.runAs, i.instanceId, nowParam(i.now), secs]
  )
  return r.rows.length ? { runId: r.rows[0].id as string } : 'busy'
}
export function createTurnRun(ownerEmail: Ident, token: Ident, i: CreateTurnRunInput): Promise<{ runId: string } | 'busy'> {
  return withTx(ownerEmail, token, (c) => createTurnRunTx(c, String(ownerEmail), i)) as Promise<{ runId: string } | 'busy'>
}

// ---- appendTurnEvents ------------------------------------------------------------------------------------------------

/**
 * Stores one batch of events (seq_from..seq_to) AND renews the lease, in one transaction. Answers what the runner must know after every flush:
 * `leaseHeld` false = this instance no longer holds a running run (recovered, cancelled elsewhere, the chat was deleted): nothing was stored and
 * the runner must stop without committing; `cancelRequested` = a stop was asked (requestCancel) and the runner should abort.
 * A retried batch (same seqFrom) is stored once. The events of a batch are numbered seqFrom, seqFrom+1, ... in order.
 */
export async function appendTurnEventsTx(
  c: DbClient,
  ownerEmail: string,
  runId: string,
  instanceId: string,
  batch: TurnBatch,
  leaseMs: number,
  now?: Now
): Promise<{ cancelRequested: boolean; leaseHeld: boolean }> {
  if (!Number.isInteger(batch?.seqFrom) || !Number.isInteger(batch?.seqTo) || batch.seqFrom < 1 || batch.seqTo < batch.seqFrom) {
    throw new RangeError('invalid seq range: need integers 1 <= seqFrom <= seqTo')
  }
  if (!Array.isArray(batch.events)) throw new TypeError('events must be an array')
  const secs = leaseSecs(leaseMs)
  if (!isUuid(runId)) return { cancelRequested: false, leaseHeld: false }
  const u = await c.query(
    `UPDATE turn_runs SET last_seq = GREATEST(last_seq, $4::int), lease_expires_at = COALESCE($5::timestamptz, now()) + make_interval(secs => $6::double precision)
      WHERE id = $1::uuid AND owner_email = $2 AND instance_id = $3 AND status = 'running'
      RETURNING cancel_requested_at IS NOT NULL AS cancel_requested`,
    [runId, ownerEmail, instanceId, batch.seqTo, nowParam(now), secs]
  )
  if (!u.rows.length) return { cancelRequested: false, leaseHeld: false }
  await c.query(
    `INSERT INTO turn_events (run_id, owner_email, seq_from, seq_to, events) VALUES ($1::uuid, $2, $3, $4, $5::jsonb)
     ON CONFLICT (run_id, seq_from) DO NOTHING`,
    [runId, ownerEmail, batch.seqFrom, batch.seqTo, JSON.stringify(batch.events)]
  )
  return { cancelRequested: u.rows[0].cancel_requested === true, leaseHeld: true }
}
export function appendTurnEvents(ownerEmail: Ident, token: Ident, runId: string, instanceId: string, batch: TurnBatch, leaseMs: number, now?: Now) {
  return withTx(ownerEmail, token, (c) => appendTurnEventsTx(c, String(ownerEmail), runId, instanceId, batch, leaseMs, now)) as Promise<{ cancelRequested: boolean; leaseHeld: boolean }>
}

// ---- finishTurnRun ---------------------------------------------------------------------------------------------------

export interface FinishTurnRunInput {
  status: TurnFinalStatus
  /** a CODE (^[a-z_]{1,48}$), never a message; the database refuses anything else */
  errorCode: string | null
  messageId: string | number | null
  now?: Now
}

/** Ends a running run. Guarded by the instance that holds it and by `running`: false when another instance, a recovery or an earlier finish got there. */
export async function finishTurnRunTx(c: DbClient, ownerEmail: string, runId: string, instanceId: string, f: FinishTurnRunInput): Promise<boolean> {
  if (!TURN_FINAL_STATUSES.includes(f.status)) throw new RangeError(`status must be one of ${TURN_FINAL_STATUSES.join(', ')}`)
  if (!isUuid(runId)) return false
  const r = await c.query(
    `UPDATE turn_runs SET status = $4, error_code = $5, message_id = $6::bigint, finished_at = COALESCE($7::timestamptz, now())
      WHERE id = $1::uuid AND owner_email = $2 AND instance_id = $3 AND status = 'running'`,
    [runId, ownerEmail, instanceId, f.status, f.errorCode, f.messageId ?? null, nowParam(f.now)]
  )
  return (r.rowCount ?? 0) === 1
}
export function finishTurnRun(ownerEmail: Ident, token: Ident, runId: string, instanceId: string, f: FinishTurnRunInput): Promise<boolean> {
  return withTx(ownerEmail, token, (c) => finishTurnRunTx(c, String(ownerEmail), runId, instanceId, f)) as Promise<boolean>
}

// ---- requestCancel ---------------------------------------------------------------------------------------------------

/** Asks the holder of a running run to stop (it sees `cancelRequested` on its next flush). 'not_found' for a missing run AND for another user's. */
export async function requestCancelTx(c: DbClient, ownerEmail: string, runId: string, now?: Now): Promise<'cancelling' | 'not_running' | 'not_found'> {
  if (!isUuid(runId)) return 'not_found'
  const u = await c.query(
    `UPDATE turn_runs SET cancel_requested_at = COALESCE(cancel_requested_at, COALESCE($3::timestamptz, now()))
      WHERE id = $1::uuid AND owner_email = $2 AND status = 'running' RETURNING id`,
    [runId, ownerEmail, nowParam(now)]
  )
  if (u.rows.length) return 'cancelling'
  const e = await c.query(`SELECT 1 FROM turn_runs WHERE id = $1::uuid AND owner_email = $2`, [runId, ownerEmail])
  return e.rows.length ? 'not_running' : 'not_found'
}
export function requestCancel(ownerEmail: Ident, token: Ident, runId: string, now?: Now) {
  return withTx(ownerEmail, token, (c) => requestCancelTx(c, String(ownerEmail), runId, now)) as Promise<'cancelling' | 'not_running' | 'not_found'>
}

// ---- activeTurnForSession --------------------------------------------------------------------------------------------

export interface ActiveTurn {
  runId: string
  status: TurnRunStatus
  lastSeq: number
}

/**
 * The chat's latest run when it is `running`; with `recentEndedMs` > 0 also when it ended in that window with a status other than `succeeded`
 * (so the client can say "interrupted"). Otherwise null. Does not recover expired leases: the caller runs recoverExpired first.
 */
export async function activeTurnForSessionTx(c: DbClient, ownerEmail: string, sessionId: SessionId, o: { now?: Now; recentEndedMs?: number } = {}): Promise<ActiveTurn | null> {
  const recent = Number.isFinite(o.recentEndedMs) && (o.recentEndedMs as number) > 0 ? (o.recentEndedMs as number) : 0
  const r = await c.query(
    `SELECT id, status, last_seq FROM turn_runs
      WHERE owner_email = $1 AND session_id = $2::bigint
        AND (status = 'running' OR ($4::double precision > 0 AND status <> 'succeeded'
             AND finished_at >= COALESCE($3::timestamptz, now()) - make_interval(secs => $4::double precision / 1000)))
      ORDER BY started_at DESC LIMIT 1`,
    [ownerEmail, sessionId, nowParam(o.now), recent]
  )
  const row = r.rows[0]
  return row ? { runId: row.id as string, status: row.status as TurnRunStatus, lastSeq: Number(row.last_seq) } : null
}
export function activeTurnForSession(ownerEmail: Ident, token: Ident, sessionId: SessionId, o: { now?: Now; recentEndedMs?: number } = {}) {
  return withTx(ownerEmail, token, (c) => activeTurnForSessionTx(c, String(ownerEmail), sessionId, o)) as Promise<ActiveTurn | null>
}

// ---- readTurnEvents --------------------------------------------------------------------------------------------------

export const READ_EVENTS_DEFAULT_LIMIT = 500
const READ_EVENTS_MAX_LIMIT = 5000

/**
 * The events with seq > afterSeq, in order (at most `limit`, cut inside a batch if need be: the next call passes the last seq it got), with the
 * run's status and last_seq. null when the run does not exist OR is not the owner's (the route answers 404 for both).
 */
export async function readTurnEventsTx(
  c: DbClient,
  ownerEmail: string,
  runId: string,
  afterSeq: number,
  limit: number = READ_EVENTS_DEFAULT_LIMIT
): Promise<{ events: SeqEvent[]; status: TurnRunStatus; lastSeq: number } | null> {
  if (!isUuid(runId)) return null
  const after = Number.isFinite(afterSeq) ? Math.max(0, Math.floor(afterSeq)) : 0
  const max = Number.isFinite(limit) ? Math.min(READ_EVENTS_MAX_LIMIT, Math.max(1, Math.floor(limit))) : READ_EVENTS_DEFAULT_LIMIT
  const run = await c.query(`SELECT status, last_seq FROM turn_runs WHERE id = $1::uuid AND owner_email = $2`, [runId, ownerEmail])
  if (!run.rows.length) return null
  // every batch holds at least one event, so `max` batches always cover `max` events
  const b = await c.query(
    `SELECT seq_from, events FROM turn_events WHERE run_id = $1::uuid AND owner_email = $2 AND seq_to > $3::int ORDER BY seq_from LIMIT $4::int`,
    [runId, ownerEmail, after, max]
  )
  const events: SeqEvent[] = []
  for (const row of b.rows) {
    const list = row.events as TurnEvent[]
    for (let k = 0; k < list.length && events.length < max; k++) {
      const seq = Number(row.seq_from) + k
      if (seq > after) events.push({ seq, event: list[k] as TurnEvent })
    }
  }
  return { events, status: run.rows[0].status as TurnRunStatus, lastSeq: Number(run.rows[0].last_seq) }
}
export function readTurnEvents(ownerEmail: Ident, token: Ident, runId: string, afterSeq: number, limit: number = READ_EVENTS_DEFAULT_LIMIT) {
  return withTx(ownerEmail, token, (c) => readTurnEventsTx(c, String(ownerEmail), runId, afterSeq, limit)) as Promise<{ events: SeqEvent[]; status: TurnRunStatus; lastSeq: number } | null>
}
