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
import { publishUserEventSafe, userEventCommitted } from './userEvents.ts'
import type { DbClient, Ident } from './pool.ts'
import { turnAdmissionLockName } from '../lockKeys.ts'
import { insertOwnedMessage } from '../ownerScopedWrites.ts'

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

/** A batch the run cannot take: `turn_seq_invalid` (range and event count disagree), `turn_seq_gap` (it does not start at last_seq + 1) or `turn_seq_conflict` (the range was stored with other events). Never stored, never renews the lease. */
export class TurnSeqError extends Error {
  readonly code: 'turn_seq_invalid' | 'turn_seq_gap' | 'turn_seq_conflict'
  constructor(code: 'turn_seq_invalid' | 'turn_seq_gap' | 'turn_seq_conflict', message: string) {
    super(message)
    this.name = 'TurnSeqError'
    this.code = code
  }
}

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

/**
 * Recovery for the next creator of a run in a chat: moves EVERY expired `running` run of the chat to `interrupted`, whoever owns it. A project member's
 * run on a shared chat is invisible to the chat owner (turn_runs_owner), so the owner-scoped recoverExpired cannot clear it and the unique index would
 * answer `busy` for good. Row-level security decides which rows this can touch (migration 0039, aitr_runs_recover: an expired running run of a chat the
 * caller sees), and ITS expiry clock is the server's now(): nothing here can move it, so `now` below only narrows this statement. A run of another
 * member is therefore recoverable only after its lease really lapsed on the database clock. No events are read.
 */
async function recoverChatLeasesTx(c: DbClient, sessionId: SessionId, now: Now): Promise<number> {
  const r = await c.query(
    `UPDATE turn_runs SET status = 'interrupted', error_code = '${TURN_INTERRUPTED_CODE}', finished_at = COALESCE($2::timestamptz, now())
      WHERE session_id = $1::bigint AND status = 'running' AND lease_expires_at < COALESCE($2::timestamptz, now())`,
    [sessionId, nowParam(now)]
  )
  return r.rowCount ?? 0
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
  /** the owner's cap of live runs (every process): counted and inserted under a per-owner advisory lock, so concurrent starts cannot exceed it */
  maxActive?: number
}

/**
 * Opens a run for the chat. An expired lease of the chat, the caller's or another member's, is recovered FIRST, in the same transaction, so a crashed run never blocks the next turn.
 * 'busy' = the partial unique index (one running run per chat) rejected the insert: a live run holds the chat (in this or another process).
 * The caller must be able to see the chat (the policy's WITH CHECK), otherwise the insert is refused by row-level security.
 */
export async function createTurnRunTx(c: DbClient, ownerEmail: string, i: CreateTurnRunInput): Promise<{ runId: string } | 'busy' | 'limit'> {
  if (!TURN_ROUTES.includes(i.route)) throw new RangeError(`unknown route ${String(i.route)}`)
  const secs = leaseSecs(i.leaseMs)
  await recoverChatLeasesTx(c, i.sessionId, i.now) // the caller's own expired run and any other member's, in this transaction
  if (i.maxActive !== undefined) {
    // the cap and the insert are ONE step per owner: two starts on different chats (or replicas) cannot both read "room for one more"
    await c.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [turnAdmissionLockName(ownerEmail)])
    if ((await countActiveTurnRunsTx(c, ownerEmail, i.now)) >= i.maxActive) return 'limit'
  }
  const r = await c.query(
    `INSERT INTO turn_runs (owner_email, session_id, route, run_as, instance_id, started_at, lease_expires_at)
     VALUES ($1, $2::bigint, $3, $4, $5, COALESCE($6::timestamptz, now()), COALESCE($6::timestamptz, now()) + make_interval(secs => $7::double precision))
     ON CONFLICT (session_id) WHERE status = 'running' DO NOTHING
     RETURNING id`,
    [ownerEmail, i.sessionId, i.route, i.runAs, i.instanceId, nowParam(i.now), secs]
  )
  return r.rows.length ? { runId: r.rows[0].id as string } : 'busy'
}
export function createTurnRun(ownerEmail: Ident, token: Ident, i: CreateTurnRunInput): Promise<{ runId: string } | 'busy' | 'limit'> {
  return withTx(ownerEmail, token, (c) => createTurnRunTx(c, String(ownerEmail), i)) as Promise<{ runId: string } | 'busy' | 'limit'>
}

// ---- appendTurnEvents ------------------------------------------------------------------------------------------------

/**
 * Stores one batch of events (seq_from..seq_to) AND renews the lease, in one transaction. Answers what the runner must know after every flush:
 * `leaseHeld` false = this instance no longer holds a running run (recovered, cancelled elsewhere, the chat was deleted): nothing was stored and
 * the runner must stop without committing; `cancelRequested` = a stop was asked (requestCancel) and the runner should abort.
 * The stream has no holes: the batch must hold exactly seqTo - seqFrom + 1 events and start at last_seq + 1, otherwise a TurnSeqError is thrown and
 * nothing changes (a replay cursor can then never skip an event). A RETRY of the batch just stored (same seqFrom, seqTo AND events, e.g. the ack was lost)
 * stores nothing again and only renews the lease; the same range with other events is a `turn_seq_conflict` and renews nothing.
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
    throw new TurnSeqError('turn_seq_invalid', 'invalid seq range: need integers 1 <= seqFrom <= seqTo')
  }
  if (!Array.isArray(batch.events)) throw new TypeError('events must be an array')
  if (batch.events.length !== batch.seqTo - batch.seqFrom + 1) {
    throw new TurnSeqError('turn_seq_invalid', `seq range ${batch.seqFrom}..${batch.seqTo} does not match the event count ${batch.events.length}`)
  }
  const secs = leaseSecs(leaseMs)
  if (!isUuid(runId)) return { cancelRequested: false, leaseHeld: false }
  const at = nowParam(now)
  const u = await c.query(
    `UPDATE turn_runs SET last_seq = $4::int, lease_expires_at = COALESCE($5::timestamptz, now()) + make_interval(secs => $6::double precision)
      WHERE id = $1::uuid AND owner_email = $2 AND instance_id = $3 AND status = 'running' AND last_seq = $4::int - $7::int
      RETURNING cancel_requested_at IS NOT NULL AS cancel_requested`,
    [runId, ownerEmail, instanceId, batch.seqTo, at, secs, batch.events.length]
  )
  if (!u.rows.length) {
    // not the contiguous next batch: no longer ours (leaseHeld false), a retry of the batch just stored, or a gap / overlap (refused)
    const held = await c.query(
      `SELECT r.last_seq, cancel_requested_at IS NOT NULL AS cancel_requested,
              (SELECT e.seq_to FROM turn_events e WHERE e.run_id = r.id AND e.seq_from = $4::int) AS stored_to,
              (SELECT e.events = $5::jsonb FROM turn_events e WHERE e.run_id = r.id AND e.seq_from = $4::int) AS same_events
         FROM turn_runs r WHERE r.id = $1::uuid AND r.owner_email = $2 AND r.instance_id = $3 AND r.status = 'running'`,
      [runId, ownerEmail, instanceId, batch.seqFrom, JSON.stringify(batch.events)]
    )
    const row = held.rows[0]
    if (!row) return { cancelRequested: false, leaseHeld: false }
    if (row.stored_to !== null && Number(row.stored_to) === batch.seqTo) {
      // the same range again: only the SAME events are an idempotent retry; others are refused, and the lease is not renewed
      if (row.same_events !== true) throw new TurnSeqError('turn_seq_conflict', `batch ${batch.seqFrom}..${batch.seqTo} was already stored with different events`)
      await c.query(
        `UPDATE turn_runs SET lease_expires_at = COALESCE($4::timestamptz, now()) + make_interval(secs => $5::double precision)
          WHERE id = $1::uuid AND owner_email = $2 AND instance_id = $3 AND status = 'running'`,
        [runId, ownerEmail, instanceId, at, secs]
      )
      return { cancelRequested: row.cancel_requested === true, leaseHeld: true }
    }
    throw new TurnSeqError('turn_seq_gap', `batch ${batch.seqFrom}..${batch.seqTo} does not start at last_seq + 1 (last_seq is ${Number(row.last_seq)})`)
  }
  await c.query(
    `INSERT INTO turn_events (run_id, owner_email, seq_from, seq_to, events) VALUES ($1::uuid, $2, $3, $4, $5::jsonb)`,
    [runId, ownerEmail, batch.seqFrom, batch.seqTo, JSON.stringify(batch.events)]
  )
  return { cancelRequested: u.rows[0].cancel_requested === true, leaseHeld: true }
}
export function appendTurnEvents(ownerEmail: Ident, token: Ident, runId: string, instanceId: string, batch: TurnBatch, leaseMs: number, now?: Now) {
  return withTx(ownerEmail, token, (c) => appendTurnEventsTx(c, String(ownerEmail), runId, instanceId, batch, leaseMs, now)) as Promise<{ cancelRequested: boolean; leaseHeld: boolean }>
}

// ---- touchTurnRun ----------------------------------------------------------------------------------------------------

/**
 * Renews the lease of a run that has nothing to flush (a long tool call is silent) and reads the stop request, in one statement. The same answer as
 * appendTurnEvents gives: `leaseHeld` false = this instance no longer holds a running run; `cancelRequested` = a stop was asked.
 */
export async function touchTurnRunTx(c: DbClient, ownerEmail: string, runId: string, instanceId: string, leaseMs: number, now?: Now): Promise<{ cancelRequested: boolean; leaseHeld: boolean }> {
  const secs = leaseSecs(leaseMs)
  if (!isUuid(runId)) return { cancelRequested: false, leaseHeld: false }
  const r = await c.query(
    `UPDATE turn_runs SET lease_expires_at = COALESCE($4::timestamptz, now()) + make_interval(secs => $5::double precision)
      WHERE id = $1::uuid AND owner_email = $2 AND instance_id = $3 AND status = 'running'
      RETURNING cancel_requested_at IS NOT NULL AS cancel_requested`,
    [runId, ownerEmail, instanceId, nowParam(now), secs]
  )
  return r.rows.length ? { cancelRequested: r.rows[0].cancel_requested === true, leaseHeld: true } : { cancelRequested: false, leaseHeld: false }
}
export function touchTurnRun(ownerEmail: Ident, token: Ident, runId: string, instanceId: string, leaseMs: number, now?: Now) {
  return withTx(ownerEmail, token, (c) => touchTurnRunTx(c, String(ownerEmail), runId, instanceId, leaseMs, now)) as Promise<{ cancelRequested: boolean; leaseHeld: boolean }>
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
      WHERE id = $1::uuid AND owner_email = $2 AND instance_id = $3 AND status = 'running'
      RETURNING session_id::text AS session_id, (backgrounded_at IS NOT NULL AND opened_at IS NULL) AS unseen`,
    [runId, ownerEmail, instanceId, f.status, f.errorCode, f.messageId ?? null, nowParam(f.now)]
  )
  if ((r.rowCount ?? 0) !== 1) return false
  // F5: only a run the user left (backgrounded) and has not opened is news for her other tabs; a run she watched needs no push (ids and status only)
  if (r.rows[0].unseen === true) {
    await publishUserEventSafe(c, ownerEmail, { kind: 'turn_finished', payload: { runId, sessionId: r.rows[0].session_id, status: f.status === 'interrupted' ? 'failed' : f.status } })
  }
  return true
}
export async function finishTurnRun(ownerEmail: Ident, token: Ident, runId: string, instanceId: string, f: FinishTurnRunInput): Promise<boolean> {
  const done = (await withTx(ownerEmail, token, (c) => finishTurnRunTx(c, String(ownerEmail), runId, instanceId, f))) as boolean
  if (done) userEventCommitted(String(ownerEmail))
  return done
}

// ---- salvageTurnRun ---------------------------------------------------------------------------------------------------

/**
 * The ONE arbiter between the engine's normal commit (commitTurnAnswer) and the shutdown salvage: `turn_runs.message_id` of the engine's OWN run
 * (its id, this instance, still `running`; never "the chat's current run": a late commit from an interrupted run must not claim its successor).
 * Whoever sets it first wins; the other sees it set and adopts that message. The conditional UPDATE row-locks the run, so a second writer waits for
 * the first one's transaction to end and then reads its outcome (never two rows, whichever order or interleaving).
 *   claimed  this message is the run's answer
 *   lost     another writer's message already is the run's answer: roll yours back and adopt `messageId`
 *   dropped  the run is no longer this engine's (ended, held by another instance, unknown) and records no answer: write nothing, whether or not the
 *            chat has a newer run. Without a fence a late row could land after a successor or a regenerate completed and become the newest answer
 */
export async function claimRunAnswerTx(
  c: DbClient,
  ownerEmail: string,
  run: { id: string; instanceId: string },
  messageId: string | number
): Promise<{ state: 'claimed' | 'lost' | 'dropped'; messageId: string }> {
  if (!isUuid(run.id)) return { state: 'dropped', messageId: String(messageId) }
  const u = await c.query(
    `UPDATE turn_runs SET message_id = $4::bigint
      WHERE id = $1::uuid AND owner_email = $2 AND instance_id = $3 AND status = 'running' AND message_id IS NULL RETURNING id`,
    [run.id, ownerEmail, run.instanceId, messageId]
  )
  if (u.rows.length) return { state: 'claimed', messageId: String(messageId) }
  const e = await c.query(`SELECT message_id FROM turn_runs WHERE id = $1::uuid AND owner_email = $2`, [run.id, ownerEmail])
  if (e.rows[0]?.message_id != null) return { state: 'lost', messageId: String(e.rows[0].message_id) }
  return { state: 'dropped', messageId: String(messageId) }
}

/**
 * The shutdown drain's last resort (server/domains/chat/turnRunner.ts drain): saves the partial answer of a run whose engine never finished it, ONCE per run.
 * It writes under a savepoint and then claims `turn_runs.message_id` (claimRunAnswerTx's key): if the run already has an answer (the engine's commit
 * got there first, or another salvage), or any other assistant row of this chat appeared since the run began (a writer that does not claim; one run
 * per chat is live at a time), the savepoint is rolled back and that message is adopted, never doubled. It takes no lock before it writes, so a
 * late engine commit is never held up by a salvage in flight. `saved` is true only for the caller whose row stayed.
 */
export async function salvageTurnRunTx(
  c: DbClient,
  ownerEmail: string,
  runId: string,
  instanceId: string,
  o: { content: string }
): Promise<{ messageId: string | null; saved: boolean }> {
  if (!isUuid(runId)) return { messageId: null, saved: false }
  const r = await c.query(
    `SELECT session_id, started_at, message_id FROM turn_runs WHERE id = $1::uuid AND owner_email = $2 AND instance_id = $3 AND status = 'running'`,
    [runId, ownerEmail, instanceId]
  )
  const run = r.rows[0]
  if (!run) return { messageId: null, saved: false }
  if (run.message_id != null) return { messageId: String(run.message_id), saved: false }
  /** records `id` as the run's answer unless one is recorded already; returns the one that stands */
  const adopt = async (id: string) => {
    const u = await c.query(
      `UPDATE turn_runs SET message_id = COALESCE(message_id, $2::bigint) WHERE id = $1::uuid AND status = 'running' RETURNING message_id`,
      [runId, id]
    )
    return { messageId: u.rows.length ? String(u.rows[0].message_id) : id, saved: false }
  }
  const others = (except: string | null) =>
    c.query(
      `SELECT id FROM chat_messages WHERE session_id = $1 AND role = 'assistant' AND created_at >= $2 AND ($3::bigint IS NULL OR id <> $3::bigint) ORDER BY id LIMIT 1`,
      [run.session_id, run.started_at, except]
    )
  const had = await others(null)
  if (had.rows.length) return adopt(String(had.rows[0].id))
  await c.query('SAVEPOINT salvage_answer')
  const m = await insertOwnedMessage(c, ownerEmail, { sessionId: run.session_id, role: 'assistant', content: o.content })
  const mine = String(m.id)
  const other = await others(mine) // a fresh statement: it sees an answer committed while this INSERT waited
  if (other.rows.length) {
    await c.query('ROLLBACK TO SAVEPOINT salvage_answer')
    return adopt(String(other.rows[0].id))
  }
  const claim = await c.query(
    `UPDATE turn_runs SET message_id = $2::bigint WHERE id = $1::uuid AND instance_id = $3 AND status = 'running' AND message_id IS NULL RETURNING id`,
    [runId, mine, instanceId]
  )
  if (!claim.rows.length) {
    await c.query('ROLLBACK TO SAVEPOINT salvage_answer')
    const cur = await c.query(`SELECT message_id FROM turn_runs WHERE id = $1::uuid`, [runId])
    return { messageId: cur.rows[0]?.message_id != null ? String(cur.rows[0].message_id) : null, saved: false }
  }
  await c.query('RELEASE SAVEPOINT salvage_answer')
  return { messageId: mine, saved: true }
}
export function salvageTurnRun(ownerEmail: Ident, token: Ident, runId: string, instanceId: string, o: { content: string }) {
  return withTx(ownerEmail, token, (c) => salvageTurnRunTx(c, String(ownerEmail), runId, instanceId, o)) as Promise<{ messageId: string | null; saved: boolean }>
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

// ---- background / unread (bg-turns) ---------------------------------------------------------------------------------

/**
 * The user left the chat of this run (it keeps running): mark it. A second leave of the same run clears an earlier open, so the dot comes back for
 * what is still unseen. Returns false for a run that is not the caller's (the route answers 404, same as a missing id).
 */
export async function markBackgroundedTx(c: DbClient, ownerEmail: string, runId: string): Promise<boolean> {
  if (!isUuid(runId)) return false
  const r = await c.query(`UPDATE turn_runs SET backgrounded_at = now(), opened_at = NULL WHERE id = $1::uuid AND owner_email = $2 RETURNING id`, [runId, ownerEmail])
  return r.rows.length > 0
}
export function markBackgrounded(ownerEmail: Ident, token: Ident, runId: string) {
  return withTx(ownerEmail, token, (c) => markBackgroundedTx(c, String(ownerEmail), runId)) as Promise<boolean>
}

/** The owner opened the chat: every backgrounded run of it that is not opened yet is, so the dot clears (and a run still going will not raise one). */
export async function markOpenedTx(c: DbClient, ownerEmail: string, sessionId: SessionId): Promise<number> {
  const r = await c.query(
    `UPDATE turn_runs SET opened_at = now() WHERE owner_email = $1 AND session_id = $2::bigint AND backgrounded_at IS NOT NULL AND opened_at IS NULL`,
    [ownerEmail, sessionId]
  )
  return r.rowCount ?? 0
}
export function markOpened(ownerEmail: Ident, token: Ident, sessionId: SessionId) {
  return withTx(ownerEmail, token, (c) => markOpenedTx(c, String(ownerEmail), sessionId)) as Promise<number>
}

export interface UnreadTurns {
  /** chats whose backgrounded turn ended and is not opened: `failed` for a failed or interrupted run, `succeeded` otherwise (a stop by the user is not news) */
  unread: { sessionId: string; status: 'succeeded' | 'failed' }[]
  /** chats with a backgrounded run still going */
  running: string[]
}
export async function unreadTurnsTx(c: DbClient, ownerEmail: string): Promise<UnreadTurns> {
  const r = await c.query(
    `SELECT DISTINCT ON (session_id) session_id::text AS session_id, status
       FROM turn_runs
      WHERE owner_email = $1 AND backgrounded_at IS NOT NULL AND opened_at IS NULL
        AND (status = 'running' OR (status <> 'cancelled' AND finished_at IS NOT NULL))
      ORDER BY session_id, started_at DESC
      LIMIT 200`,
    [ownerEmail]
  )
  const out: UnreadTurns = { unread: [], running: [] }
  for (const x of r.rows) {
    if (x.status === 'running') out.running.push(x.session_id)
    else out.unread.push({ sessionId: x.session_id, status: x.status === 'succeeded' ? 'succeeded' : 'failed' })
  }
  return out
}
export function unreadTurns(ownerEmail: Ident, token: Ident) {
  return withTx(ownerEmail, token, (c) => unreadTurnsTx(c, String(ownerEmail))) as Promise<UnreadTurns>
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

// ---- countActiveTurnRuns / turnRunMeta -------------------------------------------------------------------------------

/** The owner's runs that are `running` with a live lease, in every process: what `turn_limit` counts. */
export async function countActiveTurnRunsTx(c: DbClient, ownerEmail: string, now?: Now): Promise<number> {
  const r = await c.query(
    `SELECT count(*)::int AS n FROM turn_runs WHERE owner_email = $1 AND status = 'running' AND lease_expires_at >= COALESCE($2::timestamptz, now())`,
    [ownerEmail, nowParam(now)]
  )
  return Number(r.rows[0]?.n ?? 0)
}
export function countActiveTurnRuns(ownerEmail: Ident, token: Ident, now?: Now) {
  return withTx(ownerEmail, token, (c) => countActiveTurnRunsTx(c, String(ownerEmail), now)) as Promise<number>
}

/** What the active-turn probe adds to ActiveTurn: the route and the start of the run (null when it is not the owner's). */
export async function turnRunMetaTx(c: DbClient, ownerEmail: string, runId: string): Promise<{ route: TurnRoute; startedAt: string } | null> {
  if (!isUuid(runId)) return null
  const r = await c.query(`SELECT route, started_at FROM turn_runs WHERE id = $1::uuid AND owner_email = $2`, [runId, ownerEmail])
  const row = r.rows[0]
  return row ? { route: row.route as TurnRoute, startedAt: new Date(row.started_at).toISOString() } : null
}
export function turnRunMeta(ownerEmail: Ident, token: Ident, runId: string) {
  return withTx(ownerEmail, token, (c) => turnRunMetaTx(c, String(ownerEmail), runId)) as Promise<{ route: TurnRoute; startedAt: string } | null>
}
