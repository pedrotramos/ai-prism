// The agent scheduler's database side (W4-4c, design §1.4, §1.6, §1.8, §1.9; ADR-0018).
//
// Identity. The claim, the lease recovery and the per-agent bookkeeping run in a transaction with NO user identity
// (withTx('')) in which this module, and only this module, sets app.scheduler = 'on' with set_config(..., true): the
// flag ends with the transaction and never stays on a pooled connection (a lint test, server/scheduler/identity.lint.test.ts,
// keeps the string out of every other file). The policies of migration 0015 let that identity read approved agents,
// read and write agent_runs, and insert `system` audit rows of kind agent.run.*; it reads no other table. The two calls
// made on behalf of a running run (renewLease, finishRun) use the OWNER's identity instead, like the rest of the run.
//
// Claim. One transaction per tick: pg_try_advisory_xact_lock(APR4) (the transaction-level variant: COMMIT or ROLLBACK
// releases it, so a crashed claimer cannot leave it held on a pooled socket; a second claimer is told `locked` and
// never waits), then expired leases are failed, queued manual runs are taken, and due agents are claimed with
// FOR UPDATE SKIP LOCKED, one agent_runs row per slot (UNIQUE (agent_id, slot_at) is the backstop of the lock) and
// next_run_at advanced. The transaction ends BEFORE anything executes: a run never holds it.
//
// Time. Every decision (due, grace, lease expiry) compares against SQL `COALESCE($now, now())`: the caller's `now`
// (tests) or the database's own clock. This module never reads the process clock; the process clock only arms timers
// (server/scheduler/index.ts). JS arithmetic here is between two values that both came from the database.
//
// Codes only: an agent_runs.error_code, a disabled_reason and an audit row carry codes and ids, never a message.
import { withTx } from './pool.ts'
import crypto from 'node:crypto'
import { AGENT_SCHEDULER_LOCK_KEY, SCHEDULE_CLAIM_LOCK_KEY, SCHEDULE_KEY_ROTATION_LOCK_KEY, schedulesEnvelopeLockName, schedulesLockName } from '../lockKeys.ts'
import type { DbClient } from './pool.ts'
import { recordAdminAction, SYSTEM_ACTOR } from '../audit.ts'
import type { AgentDefinition, AgentSchedule } from '../agents/definition.ts'
import { NEUTRAL_RUN_ERRORS } from '../scheduler/run.ts'
import type { ClaimedRun, RunOutcome } from '../scheduler/run.ts'
import { logger } from '../log.ts'
import { groupRuns, MAX_RUNS_PER_DISPATCH } from './schedules.ts'

// The advisory-lock key of the claim lives in server/lockKeys.ts (0x41505234, "APR4"), re-exported here.
export { AGENT_SCHEDULER_LOCK_KEY }
/** consecutive transient failures that disable a schedule (design §1.8) */
export const DEFAULT_FAILURE_THRESHOLD = 3
/** claim rounds per tick: a batch of skipped (missed, overlap) agents must not starve the ones behind it */
const MAX_CLAIM_ROUNDS = 50

type Raw = Record<string, any> // any: a pg row
type Now = { now?: Date | null }

// `$n` of the statements below is this expression: the caller's clock when given, else the database's
/** SQL: the admin's persisted envelope switch is on (an absent or non-true value is off) */
const ENVELOPE_ON = `COALESCE((SELECT value FROM app_settings WHERE key = 'schedules_enabled') = 'true'::jsonb, false)`
const NOW = (n: number) => `COALESCE($${n}::timestamptz, now())`
const nowParam = (o?: Now): string | null => (o?.now instanceof Date && Number.isFinite(o.now.getTime()) ? o.now.toISOString() : null)
const isId = (id: unknown): id is string => typeof id === 'string' && /^\d{1,18}$/.test(id)
const iso = (v: unknown): string => (v instanceof Date ? v.toISOString() : String(v))

/** The scheduler identity for the rest of this transaction. The only place app.scheduler is written. */
async function asScheduler(c: DbClient): Promise<void> {
  await c.query(`SELECT set_config('app.scheduler', 'on', true)`)
}

export interface ClaimOptions {
  instanceId: string
  /** this instance's free slots (runs it may start now) */
  limit: number
  /** the most runs running at once across every instance */
  globalCap: number
  leaseMs: number
  /** an occurrence missed by more than this becomes one skipped/missed row */
  graceMs: number
  now?: Date | null
  /** first occurrence strictly after `after` (server/agents/schedule.ts) */
  next: (s: AgentSchedule, after: Date) => Date
  /** consecutive transient failures that disable an agent whose lease expired (default 3) */
  failureThreshold?: number
}

/** Fails the runs whose lease has run out and counts each as a transient failure of its agent. Inside a scheduler tx. */
async function recoverIn(c: DbClient, now: string | null, failureThreshold: number): Promise<number> {
  const r = await c.query(
    `UPDATE agent_runs SET status = 'failed', error_code = 'lease_expired', finished_at = ${NOW(1)}
      WHERE status = 'running' AND lease_expires_at <= ${NOW(1)}
      RETURNING id::text, agent_id::text, trigger`,
    [now]
  )
  for (const row of r.rows) {
    await applyOutcome(c, row.agent_id, { status: 'failed', errorCode: 'lease_expired' }, { disable: false, failureThreshold, runId: row.id, trigger: row.trigger }, now)
  }
  return r.rows.length
}

/**
 * The agent's counters and the run's audit row, for one finished run. Success resets the failure counter; a transient
 * failure adds one and disables the schedule at the threshold; a permanent one (`disable`) disables it at once;
 * cost_cap and a cancellation count for nothing. Returns false when the scheduler cannot see the agent (revoked,
 * deleted): nothing is written then.
 */
async function applyOutcome(
  c: DbClient,
  agentId: string,
  out: Pick<RunOutcome, 'status' | 'errorCode'>,
  o: { disable: boolean; failureThreshold: number; runId?: string; trigger?: string },
  now: string | null
): Promise<boolean> {
  const success = out.status === 'succeeded'
  const neutral = out.status === 'cancelled' || (out.errorCode != null && NEUTRAL_RUN_ERRORS.has(out.errorCode))
  const counts = !success && !neutral
  const off = `($4::boolean OR ($3::boolean AND consecutive_failures + 1 >= $5::int))`
  const r = await c.query(
    `UPDATE agents SET
        last_run_at = ${NOW(7)},
        consecutive_failures = CASE WHEN $2::boolean THEN 0 WHEN $3::boolean THEN consecutive_failures + 1 ELSE consecutive_failures END,
        disabled_reason = CASE WHEN enabled AND ${off} THEN $6::text ELSE disabled_reason END,
        next_run_at = CASE WHEN ${off} THEN NULL ELSE next_run_at END,
        enabled = enabled AND NOT ${off}
      WHERE id = $1::bigint
      RETURNING enabled, consecutive_failures`,
    [agentId, success, counts, o.disable, o.failureThreshold, out.errorCode, now]
  )
  if (!r.rows[0]) return false
  await recordAdminAction(c, SYSTEM_ACTOR, {
    action: 'agent.run.finish',
    target: `agent:${agentId}`,
    details: { runId: o.runId ?? null, trigger: o.trigger ?? null, status: out.status, errorCode: out.errorCode, disabled: !r.rows[0].enabled },
  })
  return true
}

/**
 * One claim tick. Expired leases are failed first (counted as transient failures), queued manual runs are taken, then
 * the due agents, up to min(limit, globalCap - running) runs. Returns the runs to execute (their rows are already
 * `running` with this instance's lease), how many occurrences were written as skipped, and `locked` when another
 * claimer held the lock (nothing was done; the caller just tries again at its next wake-up).
 */
export async function claimRuns(o: ClaimOptions): Promise<{ claimed: ClaimedRun[]; skipped: number; locked: boolean }> {
  const now = nowParam(o)
  const threshold = o.failureThreshold ?? DEFAULT_FAILURE_THRESHOLD
  return withTx('', null, async (c: DbClient) => {
    await asScheduler(c)
    const lock = await c.query(`SELECT pg_try_advisory_xact_lock($1) AS ok`, [AGENT_SCHEDULER_LOCK_KEY])
    if (!lock.rows[0].ok) return { claimed: [], skipped: 0, locked: true }

    await recoverIn(c, now, threshold)
    // the database's "now", read once: the same instant for every slot decision of this tick
    const at = (await c.query(`SELECT ${NOW(1)} AS now`, [now])).rows[0].now as Date
    const claimed: ClaimedRun[] = []
    let skipped = 0

    // a queued manual run whose agent is no longer approved under the same hash can never start: close it, so it
    // does not hold the agent's one active slot
    const dead = await c.query(
      `UPDATE agent_runs r SET status = 'skipped', error_code = 'approval_changed', finished_at = ${NOW(1)}
        WHERE r.status = 'queued' AND r.trigger = 'manual'
          AND NOT EXISTS (SELECT 1 FROM agents a WHERE a.id = r.agent_id AND a.status = 'approved' AND a.approval_hash = r.approval_hash)
        RETURNING r.id::text, r.agent_id::text`,
      [now]
    )
    for (const row of dead.rows) {
      skipped++
      await recordAdminAction(c, SYSTEM_ACTOR, { action: 'agent.run.skip', target: `agent:${row.agent_id}`, details: { runId: row.id, trigger: 'manual', reason: 'approval_changed' } })
    }

    const running = (await c.query(`SELECT count(*)::int AS n FROM agent_runs WHERE status = 'running'`)).rows[0].n as number
    let room = Math.max(0, Math.min(Math.floor(o.limit), Math.floor(o.globalCap) - running))

    const lease = `${NOW(1)} + make_interval(secs => $2::double precision / 1000)`
    // ---- queued manual runs ("run now"): the oldest first ----
    if (room > 0) {
      const taken = await c.query(
        `WITH picked AS (
           SELECT r.id FROM agent_runs r WHERE r.status = 'queued' AND r.trigger = 'manual'
            ORDER BY r.id FOR UPDATE SKIP LOCKED LIMIT $4
         )
         UPDATE agent_runs r SET status = 'running', lease_owner = $3, lease_expires_at = ${lease}, started_at = ${NOW(1)}
           FROM picked WHERE r.id = picked.id
         RETURNING r.id::text AS run_id, r.agent_id::text, r.owner_email, r.slot_at, r.approval_hash, r.trigger`,
        [now, o.leaseMs, o.instanceId, room]
      )
      claimed.push(...(await withAgents(c, taken.rows, o.instanceId)))
      room -= taken.rows.length
      for (const row of taken.rows) {
        await recordAdminAction(c, SYSTEM_ACTOR, { action: 'agent.run.start', target: `agent:${row.agent_id}`, details: { runId: row.run_id, trigger: 'manual', slotAt: iso(row.slot_at) } })
      }
    }

    // ---- due agents ----
    for (let round = 0; room > 0 && round < MAX_CLAIM_ROUNDS; round++) {
      const due = await c.query(
        `SELECT a.id::text AS id, a.owner_email, a.name, a.approval_hash, a.approved_snapshot, a.next_run_at
           FROM agents a
          WHERE a.enabled AND a.status = 'approved' AND a.next_run_at <= ${NOW(1)}
          ORDER BY a.next_run_at, a.id
          FOR UPDATE OF a SKIP LOCKED LIMIT $2`,
        [now, room]
      )
      if (!due.rows.length) break
      for (const a of due.rows) {
        const slot = a.next_run_at as Date
        const def = a.approved_snapshot as AgentDefinition
        let nextAt: Date
        try {
          if (!def?.schedule) throw new Error('no schedule')
          nextAt = o.next(def.schedule, at)
          if (!(nextAt instanceof Date) || !Number.isFinite(nextAt.getTime())) throw new Error('no next occurrence')
        } catch {
          // a schedule the code cannot compute never comes due: stop it, with a code the owner sees
          await c.query(`UPDATE agents SET enabled = false, next_run_at = NULL, disabled_reason = 'invalid_schedule' WHERE id = $1::bigint`, [a.id])
          await recordAdminAction(c, SYSTEM_ACTOR, { action: 'agent.run.skip', target: `agent:${a.id}`, details: { trigger: 'schedule', reason: 'invalid_schedule' } })
          skipped++
          continue
        }
        const skip = async (reason: 'missed' | 'overlap') => {
          const r = await c.query(
            `INSERT INTO agent_runs (agent_id, owner_email, trigger, slot_at, approval_hash, status, error_code, started_at, finished_at)
             VALUES ($1::bigint, $2, 'schedule', $3::timestamptz, $4, 'skipped', $5, ${NOW(6)}, ${NOW(6)})
             ON CONFLICT DO NOTHING RETURNING id::text`,
            [a.id, a.owner_email, slot, a.approval_hash, reason, now]
          )
          if (r.rows[0]) {
            skipped++
            await recordAdminAction(c, SYSTEM_ACTOR, { action: 'agent.run.skip', target: `agent:${a.id}`, details: { runId: r.rows[0].id, trigger: 'schedule', reason, slotAt: iso(slot) } })
          }
        }
        if (at.getTime() - slot.getTime() > o.graceMs) {
          await skip('missed')
        } else if ((await c.query(`SELECT 1 FROM agent_runs WHERE agent_id = $1::bigint AND status IN ('queued', 'running') LIMIT 1`, [a.id])).rows.length) {
          await skip('overlap')
        } else {
          const r = await c.query(
            `INSERT INTO agent_runs (agent_id, owner_email, trigger, slot_at, approval_hash, status, lease_owner, lease_expires_at, started_at)
             VALUES ($1::bigint, $2, 'schedule', $3::timestamptz, $4, 'running', $5, ${NOW(6)} + make_interval(secs => $7::double precision / 1000), ${NOW(6)})
             ON CONFLICT DO NOTHING RETURNING id::text`,
            [a.id, a.owner_email, slot, a.approval_hash, o.instanceId, now, o.leaseMs]
          )
          // no row: the slot (or an active run) is already taken: the constraint won, there is nothing to execute
          if (r.rows[0]) {
            room--
            claimed.push({
              runId: r.rows[0].id,
              agentId: a.id,
              agentName: a.name,
              ownerEmail: a.owner_email,
              trigger: 'schedule',
              slotAt: iso(slot),
              approvalHash: a.approval_hash,
              definition: def,
              instanceId: o.instanceId,
            })
            await recordAdminAction(c, SYSTEM_ACTOR, { action: 'agent.run.start', target: `agent:${a.id}`, details: { runId: r.rows[0].id, trigger: 'schedule', slotAt: iso(slot) } })
          }
        }
        // N missed occurrences collapse into this one: the next slot counts from now, never from the old slot
        await c.query(`UPDATE agents SET next_run_at = $2::timestamptz WHERE id = $1::bigint`, [a.id, nextAt])
      }
    }
    return { claimed, skipped, locked: false }
  })
}

// the agent rows (name, approved snapshot) of manual runs just taken, shaped as ClaimedRuns
async function withAgents(c: DbClient, runs: Raw[], instanceId: string): Promise<ClaimedRun[]> {
  if (!runs.length) return []
  const ids = [...new Set(runs.map((r) => r.agent_id))]
  const agents = (await c.query(`SELECT id::text AS id, name, approved_snapshot FROM agents WHERE id = ANY($1::bigint[])`, [ids])).rows
  const byId = new Map(agents.map((a: Raw) => [a.id, a]))
  const out: ClaimedRun[] = []
  for (const r of runs) {
    const a = byId.get(r.agent_id)
    if (!a) continue
    out.push({
      runId: r.run_id,
      agentId: r.agent_id,
      agentName: a.name,
      ownerEmail: r.owner_email,
      trigger: r.trigger,
      slotAt: iso(r.slot_at),
      approvalHash: r.approval_hash,
      definition: a.approved_snapshot as AgentDefinition,
      instanceId,
    })
  }
  return out
}

/**
 * Fails every run whose lease has expired (`failed/lease_expired`, never re-run) and counts it as a transient failure
 * of its agent. claimRuns does the same at the start of every tick; this is the same step on its own. Returns how many.
 */
export async function recoverExpiredLeases(o: Now & { failureThreshold?: number } = {}): Promise<number> {
  const now = nowParam(o)
  return withTx('', null, async (c: DbClient) => {
    await asScheduler(c)
    return recoverIn(c, now, o.failureThreshold ?? DEFAULT_FAILURE_THRESHOLD)
  })
}

/**
 * When the scheduler next has something to do: the earliest next_run_at of an enabled agent, "now" while a manual run
 * is queued, and the earliest live lease (so an expired holder is recovered one tick after expiry, not one max-sleep
 * later). null = nothing to wait for.
 */
export async function earliestNextRunAt(o: Now = {}): Promise<Date | null> {
  const now = nowParam(o)
  return withTx('', null, async (c: DbClient) => {
    await asScheduler(c)
    const r = await c.query(
      `SELECT LEAST(
         (SELECT min(next_run_at) FROM agents WHERE enabled AND status = 'approved'),
         (SELECT ${NOW(1)} WHERE EXISTS (SELECT 1 FROM agent_runs WHERE status = 'queued' AND trigger = 'manual')),
         (SELECT min(lease_expires_at) FROM agent_runs WHERE status = 'running')
       ) AS at`,
      [now]
    )
    return (r.rows[0].at as Date | null) ?? null
  })
}

/** The lease heartbeat, as the run's owner. False when the run is no longer this holder's (recovered, finished, deleted). */
export async function renewLease(ownerEmail: string, runId: string, instanceId: string, leaseMs: number, o: Now = {}): Promise<boolean> {
  if (!isId(runId)) return false
  const now = nowParam(o)
  return withTx(ownerEmail, null, async (c: DbClient) => {
    const r = await c.query(
      `UPDATE agent_runs SET lease_expires_at = ${NOW(5)} + make_interval(secs => $4::double precision / 1000)
        WHERE id = $1::bigint AND owner_email = $2 AND lease_owner = $3 AND status = 'running'`,
      [runId, ownerEmail, instanceId, leaseMs, now]
    )
    return (r.rowCount ?? 0) > 0
  })
}

/** What finishRun applies to the agent in the same transaction as the run's terminal row. */
export interface RunBookkeeping {
  agentId: string
  /** a permanent code: disable the schedule at once */
  disable: boolean
  failureThreshold: number
  trigger?: string
}

/**
 * Writes the run's outcome, as the owner, only while this instance still holds the run: a holder whose lease was
 * recovered (failed/lease_expired) gets false and writes NOTHING (no row, no counter, no audit). Codes and ids only.
 *
 * With `o.bookkeeping` the agent's side (failure counter, auto-disable, next_run_at, the agent.run.finish audit row)
 * commits in the SAME transaction, so a run is never terminal without its bookkeeping. The guarded UPDATE of the run
 * row runs under the owner's identity (the first statement, as before); only after it matched does the transaction
 * switch to the scheduler identity (no user, app.scheduler on, both transaction-local) for the agent and the audit
 * row, which the owner identity may not write. The switch happens here and nowhere else.
 */
export async function finishRun(
  ownerEmail: string,
  runId: string,
  instanceId: string,
  out: RunOutcome,
  o: Now & { bookkeeping?: RunBookkeeping } = {}
): Promise<boolean> {
  if (!isId(runId)) return false
  const now = nowParam(o)
  return withTx(ownerEmail, null, async (c: DbClient) => {
    const r = await c.query(
      `UPDATE agent_runs SET status = $4, error_code = $5, finished_at = ${NOW(11)}, lease_expires_at = NULL,
              session_id = $6::bigint, message_id = $7::bigint, cost_usd = $8::numeric, unpriced = $9, tool_names = $10::text[]
        WHERE id = $1::bigint AND owner_email = $2 AND lease_owner = $3 AND status = 'running'`,
      [runId, ownerEmail, instanceId, out.status, out.errorCode, out.sessionId, out.messageId, out.costUsd, out.unpriced === true, out.toolNames ?? [], now]
    )
    if ((r.rowCount ?? 0) === 0) return false
    const b = o.bookkeeping
    if (b && isId(b.agentId)) {
      await c.query(`SELECT set_config('app.user_email', '', true)`)
      await asScheduler(c)
      await applyOutcome(c, b.agentId, out, { disable: b.disable, failureThreshold: b.failureThreshold, runId, trigger: b.trigger }, now)
    }
    return true
  })
}

/**
 * The agent's bookkeeping after a run: last_run_at, the failure counter, auto-disable (design §1.8), and the
 * `agent.run.finish` audit row, as the scheduler identity. `disable` = a permanent code (disable at once); transient
 * failures count toward `failureThreshold`; a success resets the counter; cost_cap and cancellations count for nothing.
 */
export async function recordRunOutcome(
  agentId: string,
  out: RunOutcome,
  o: { disable: boolean; failureThreshold: number; runId?: string; trigger?: string; now?: Date | null }
): Promise<void> {
  if (!isId(agentId)) return
  const now = nowParam(o)
  await withTx('', null, async (c: DbClient) => {
    await asScheduler(c)
    await applyOutcome(c, agentId, out, o, now)
  })
}

// ---- scheduled tasks (sched-t1, design-schedules-jobs.md §5.3, §14.1; migration 0054) -------------------------------------------------------------
// The same identity and clock rules as the agent claim above, on the schedule tables, under their OWN advisory lock (APR8): a schedule claim never makes an
// agent claim answer `locked`. A tick is ONE transaction that fails stale runs, claims every due slot (one `schedule_runs` row per slot, UNIQUE (schedule_id,
// slot_at) as the backstop of the lock), groups one owner's runs of one instant into ONE `schedule_dispatches` row (at most 5 runs), advances next_run_at and
// returns the earliest remaining slot, so the engine's cache needs no read of its own. It reads schedules, bridges (job_id and state) and never schedule_contents.

export interface ScheduleClaimOptions {
  /** the process, for tracing only: nothing is stored under it (the lock and the UNIQUE slot decide who claims) */
  instanceId?: string
  /** the most runs this tick claims */
  limit: number
  /** a slot missed by more than this becomes one skipped/missed row */
  graceMs: number
  /** a run claimed or dispatched and not fired within this fails as dispatch_timeout (the lazy watchdog, in the next claim) */
  staleMs: number
  now?: Date | null
  /** first slot instant strictly after `after` for this cadence and owner (server/db/schedules.ts nextSlot) */
  next: (cadence: AgentSchedule, after: Date, ownerEmail: string) => Date
  failureThreshold?: number
}
export interface ClaimedScheduleRun {
  runId: string
  scheduleId: string
  slotAt: string
}
export interface ClaimedDispatch {
  dispatchId: string
  ownerEmail: string
  slotAt: string
  /** the owner's registered bridge job, or null (none: the dispatcher maps it to bridge_missing) */
  bridgeJobId: number | null
  bridgeState: string | null
  runs: ClaimedScheduleRun[]
}
export interface ScheduleClaimResult {
  dispatches: ClaimedDispatch[]
  skipped: number
  locked: boolean
  /** runs failed as dispatch_timeout by this tick */
  recovered: number
  /** the earliest next_run_at of an active schedule after this tick: the engine's cache, with no extra read */
  nextDueAt: Date | null
  /** the admin's envelope switch as this claim read it (authoritative; absent on `locked`): false = nothing was claimed. The engine's cache learns it. */
  enabled?: boolean
}
export interface ScheduleRunOutcome {
  status: 'succeeded' | 'failed' | 'skipped'
  errorCode: string | null
  sessionId?: string | null
  turnRunId?: string | null
  costUsd?: number | null
  unpriced?: boolean
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const ACTIVE_RUN = `('claimed', 'dispatched', 'running')`

/**
 * The schedule's counters for one finished run (inside a scheduler tx): success resets the failure counter, a transient failure adds one and pauses the
 * schedule as the system ('failing') at the threshold, `pauseReason` (a permanent code) pauses at once; a skipped run or a neutral code counts for nothing.
 */
async function applyScheduleOutcome(c: DbClient, scheduleId: string, out: ScheduleRunOutcome, o: { failureThreshold: number; pauseReason?: string | null }, now: string | null): Promise<boolean> {
  const success = out.status === 'succeeded'
  const neutral = out.status === 'skipped' || (out.errorCode != null && NEUTRAL_RUN_ERRORS.has(out.errorCode))
  const counts = !success && !neutral
  const pause = `(status = 'active' AND ($4::text IS NOT NULL OR ($3::boolean AND consecutive_failures + 1 >= $5::int)))`
  const priced = out.costUsd != null && out.unpriced !== true
  const r = await c.query(
    `UPDATE schedules SET
        last_run_at = ${NOW(8)}, last_run_status = $6, run_count = run_count + 1, updated_at = ${NOW(8)},
        consecutive_failures = CASE WHEN $2::boolean THEN 0 WHEN $3::boolean THEN consecutive_failures + 1 ELSE consecutive_failures END,
        total_cost_usd = total_cost_usd + CASE WHEN $7::boolean THEN $9::numeric ELSE 0 END,
        priced_runs = priced_runs + CASE WHEN $7::boolean THEN 1 ELSE 0 END,
        disabled_reason = CASE WHEN ${pause} THEN coalesce($4::text, 'failing') ELSE disabled_reason END,
        paused_at = CASE WHEN ${pause} THEN ${NOW(8)} ELSE paused_at END,
        next_run_at = CASE WHEN ${pause} THEN NULL ELSE next_run_at END,
        status = CASE WHEN ${pause} THEN 'paused_system' ELSE status END
      WHERE id = $1::bigint`,
    [scheduleId, success, counts, o.pauseReason ?? null, o.failureThreshold, out.status, priced, now, priced ? out.costUsd : 0]
  )
  // 0 rows is never silent: the schedule is gone, or a policy hid it (the bug this guards against was a paused schedule hidden from the scheduler)
  return (r.rowCount ?? 0) > 0
}

/** Fails the runs claimed or dispatched and never fired within staleMs, expires their dispatches and counts each as a transient failure. Inside a scheduler tx. */
async function recoverStaleSchedules(c: DbClient, now: string | null, staleMs: number, failureThreshold: number): Promise<number> {
  const r = await c.query(
    `UPDATE schedule_runs SET status = 'failed', error_code = 'dispatch_timeout', finished_at = ${NOW(1)}
      WHERE status IN ('claimed', 'dispatched') AND coalesce(dispatched_at, claimed_at) < ${NOW(1)} - make_interval(secs => $2::double precision / 1000)
      RETURNING schedule_id::text, dispatch_id`,
    [now, staleMs]
  )
  const dispatchIds = [...new Set(r.rows.map((x: Raw) => x.dispatch_id).filter(Boolean))]
  if (dispatchIds.length) {
    await c.query(`UPDATE schedule_dispatches SET status = 'expired' WHERE id = ANY($1::uuid[]) AND status IN ('claimed', 'dispatched')`, [dispatchIds])
  }
  for (const row of r.rows) {
    // a failed bookkeeping must not block every later claim: it is logged with the ids, never thrown
    if (!(await applyScheduleOutcome(c, row.schedule_id, { status: 'failed', errorCode: 'dispatch_timeout' }, { failureThreshold }, now))) {
      logger.warn('schedule claim: a stale run could not be counted on its schedule', { schedule_id: row.schedule_id })
    }
  }
  return r.rows.length
}

/**
 * One schedule claim tick (see the section header). `locked` when another claimer held the lock: nothing was done and the caller tries again soon.
 * A schedule whose cadence the code cannot compute is paused as the system ('invalid_schedule'): it never comes due.
 */
export async function claimScheduleDispatches(o: ScheduleClaimOptions): Promise<ScheduleClaimResult> {
  const now = nowParam(o)
  const threshold = o.failureThreshold ?? DEFAULT_FAILURE_THRESHOLD
  return withTx('', null, async (c: DbClient) => {
    await asScheduler(c)
    const lock = await c.query(`SELECT pg_try_advisory_xact_lock($1) AS ok`, [SCHEDULE_CLAIM_LOCK_KEY])
    if (!lock.rows[0].ok) return { dispatches: [], skipped: 0, locked: true, recovered: 0, nextDueAt: null }

    const recovered = await recoverStaleSchedules(c, now, o.staleMs, threshold)
    // the persisted envelope switch is authoritative (sched-t7, design 5.5: the global stop is immediate): a replica whose cache still says on claims nothing
    // once any replica committed off. Read in this transaction, with the clock, so it costs no extra round trip.
    // The envelope write takes this key exclusively (writeScheduleEnvelope), the claim holds it until it commits (claims already exclude each other through APR8, so only the write waits): either the off commit comes first and the
    // read below sees it (0 dispatches), or the write waits for this claim to commit, and what was claimed before the off is the accepted "already dispatched"
    // case. (A row lock FOR SHARE on app_settings would do the same, but the scheduler identity has no UPDATE policy there, so it would see no row.)
    await c.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [schedulesEnvelopeLockName()])
    const head = (await c.query(`SELECT ${NOW(1)} AS now, (SELECT value FROM app_settings WHERE key = 'schedules_enabled') AS enabled`, [now])).rows[0]
    const at = head.now as Date
    if (head.enabled !== true) {
      // off: due slots stay where they are (a slot missed while off collapses to one skipped row on the first claim after it is switched on, as after any downtime)
      const early = (await c.query(`SELECT min(next_run_at) AS at FROM schedules WHERE status = 'active'`)).rows[0].at as Date | null
      return { dispatches: [], skipped: 0, locked: false, recovered, nextDueAt: early ?? null, enabled: false }
    }
    let skipped = 0
    let room = Math.max(0, Math.floor(o.limit))
    const pending: { scheduleId: string; owner: string; slot: Date }[] = []

    for (let round = 0; room > 0 && round < MAX_CLAIM_ROUNDS; round++) {
      const due = await c.query(
        `SELECT s.id::text AS id, s.owner_email, s.cadence, s.next_run_at
           FROM schedules s WHERE s.status = 'active' AND s.next_run_at <= ${NOW(1)}
            AND (SELECT value FROM app_settings WHERE key = 'schedules_enabled') = 'true'::jsonb
          ORDER BY s.owner_email, s.next_run_at, s.id
          FOR UPDATE OF s SKIP LOCKED LIMIT $2`,
        [now, room]
      )
      if (!due.rows.length) break
      for (const s of due.rows) {
        const slot = s.next_run_at as Date
        let nextAt: Date
        try {
          nextAt = o.next(s.cadence as AgentSchedule, at, s.owner_email)
          if (!(nextAt instanceof Date) || !Number.isFinite(nextAt.getTime())) throw new Error('no next occurrence')
        } catch {
          await c.query(`UPDATE schedules SET status = 'paused_system', disabled_reason = 'invalid_schedule', paused_at = ${NOW(2)}, next_run_at = NULL WHERE id = $1::bigint`, [s.id, now])
          skipped++
          continue
        }
        const skip = async (reason: 'missed' | 'overlap') => {
          const r = await c.query(
            `INSERT INTO schedule_runs (schedule_id, owner_email, slot_at, status, error_code, claimed_at, finished_at)
             VALUES ($1::bigint, $2, $3::timestamptz, 'skipped', $4, ${NOW(5)}, ${NOW(5)}) ON CONFLICT DO NOTHING RETURNING id`,
            [s.id, s.owner_email, slot, reason, now]
          )
          if (r.rows[0]) skipped++
        }
        if (at.getTime() - slot.getTime() > o.graceMs) {
          await skip('missed')
        } else if ((await c.query(`SELECT 1 FROM schedule_runs WHERE schedule_id = $1::bigint AND status IN ${ACTIVE_RUN} LIMIT 1`, [s.id])).rows.length) {
          await skip('overlap')
        } else {
          pending.push({ scheduleId: s.id, owner: s.owner_email, slot })
          room--
        }
        // N missed occurrences collapse into this one: the next slot counts from now, never from the old slot
        await c.query(`UPDATE schedules SET next_run_at = $2::timestamptz WHERE id = $1::bigint`, [s.id, nextAt])
      }
    }

    // one dispatch per owner per instant, at most MAX_RUNS_PER_DISPATCH runs each
    const groups = groupRuns(pending, (p) => p.owner, (p) => p.slot.getTime(), MAX_RUNS_PER_DISPATCH)
    const dispatches: ClaimedDispatch[] = []
    for (const g of groups) {
      const dispatchId = crypto.randomUUID()
      const runs: ClaimedScheduleRun[] = []
      for (const p of g.runs) {
        // dispatch_id is a deferred foreign key: the runs go in first, the dispatch row after, in this one transaction
        const r = await c.query(
          `INSERT INTO schedule_runs (schedule_id, owner_email, dispatch_id, slot_at, status, claimed_at)
           VALUES ($1::bigint, $2, $3::uuid, $4::timestamptz, 'claimed', ${NOW(5)}) ON CONFLICT DO NOTHING RETURNING id::text`,
          [p.scheduleId, p.owner, dispatchId, p.slot, now]
        )
        // no row: the slot (or an active run) is already taken: the constraint won, there is nothing to dispatch
        if (r.rows[0]) runs.push({ runId: r.rows[0].id, scheduleId: p.scheduleId, slotAt: iso(p.slot) })
      }
      if (!runs.length) continue
      await c.query(`INSERT INTO schedule_dispatches (id, owner_email, status, claimed_at) VALUES ($1::uuid, $2, 'claimed', ${NOW(3)})`, [dispatchId, g.owner, now])
      dispatches.push({ dispatchId, ownerEmail: g.owner, slotAt: new Date(g.slot).toISOString(), bridgeJobId: null, bridgeState: null, runs })
    }
    if (dispatches.length) {
      const owners = [...new Set(dispatches.map((d) => d.ownerEmail))]
      const bridges = await c.query(`SELECT owner_email, job_id, state FROM schedule_bridges WHERE owner_email = ANY($1::text[])`, [owners])
      const by = new Map<string, Raw>(bridges.rows.map((b: Raw) => [b.owner_email, b]))
      for (const d of dispatches) {
        const b = by.get(d.ownerEmail)
        if (b) {
          d.bridgeJobId = Number(b.job_id)
          d.bridgeState = b.state
        }
      }
    }
    const next = (await c.query(`SELECT min(next_run_at) AS at FROM schedules WHERE status = 'active'`)).rows[0].at as Date | null
    return { dispatches, skipped, locked: false, recovered, nextDueAt: next ?? null, enabled: true }
  })
}

/**
 * Writes a schedule run's outcome as its owner, once (only while it is claimed, dispatched or running), and, in the SAME transaction, the schedule's counters
 * under the scheduler identity (a run is never terminal without its bookkeeping). False when the run is not the owner's or already terminal: nothing is written.
 */
export async function finishScheduleRun(
  ownerEmail: string,
  runId: string,
  out: ScheduleRunOutcome,
  o: Now & { failureThreshold?: number; pauseReason?: string | null } = {}
): Promise<boolean> {
  if (typeof runId !== 'string' || !/^[0-9a-f-]{36}$/i.test(runId)) return false
  const now = nowParam(o)
  return withTx(ownerEmail, null, async (c: DbClient) => {
    const r = await c.query(
      `UPDATE schedule_runs SET status = $3, error_code = $4, finished_at = ${NOW(9)}, session_id = $5::bigint, turn_run_id = $6::uuid, cost_usd = $7::numeric, unpriced = $8
        WHERE id = $1::uuid AND owner_email = $2 AND status IN ${ACTIVE_RUN} RETURNING schedule_id::text`,
      [runId, ownerEmail, out.status, out.errorCode, out.sessionId ?? null, out.turnRunId ?? null, out.costUsd ?? null, out.unpriced === true, now]
    )
    if (!r.rows[0]) return false
    await c.query(`SELECT set_config('app.user_email', '', true)`)
    await asScheduler(c)
    // a run is never terminal without its counters: if the schedule's row cannot be updated the whole transaction rolls back, the run stays active and the
    // caller retries (the engine's finish does, and the stale watchdog fails it if it never lands)
    if (!(await applyScheduleOutcome(c, r.rows[0].schedule_id, out, { failureThreshold: o.failureThreshold ?? DEFAULT_FAILURE_THRESHOLD, pauseReason: o.pauseReason }, now))) {
      throw new Error('schedule_bookkeeping_lost')
    }
    return true
  })
}

/**
 * The engine's boot read, ONE call: the earliest slot of an active schedule and the admin's envelope switch (app_settings 'schedules_enabled', absent = off).
 * The only database read of the engine with no user present.
 */
export async function loadScheduleState(): Promise<{ enabled: boolean; nextDueAt: Date | null }> {
  return withTx('', null, async (c: DbClient) => {
    await asScheduler(c)
    const r = await c.query(
      `SELECT (SELECT min(next_run_at) FROM schedules WHERE status = 'active') AS at,
              (SELECT value FROM app_settings WHERE key = 'schedules_enabled') AS enabled`
    )
    return { enabled: r.rows[0].enabled === true, nextDueAt: (r.rows[0].at as Date | null) ?? null }
  })
}

// ---- "Executar agora" (sched-t5, design-schedules-jobs.md 14.1) ----------------------------------------------------------------------------------
export type ManualRunResult =
  | { kind: 'queued'; dispatch: ClaimedDispatch }
  | { kind: 'not_found' }
  | { kind: 'admin_paused' }
  | { kind: 'not_runnable' }
  | { kind: 'not_activated' }
  | { kind: 'run_pending' }
  | { kind: 'schedules_off' }

/**
 * The owner's "Executar agora": one manual run (slot = now) in its own dispatch, claimed exactly as a due slot is, so the dispatcher takes it from here. The
 * owner is named by the caller (the proxy's identity) and by every statement; another user's schedule is `not_found`. The schedule row is locked, so two
 * clicks at once make one run and one `run_pending` (the unique index on active runs is the backstop). It writes as the scheduler identity because the
 * owner has no insert policy on runs and dispatches: the fire is the only place a user's session changes them.
 */
export async function queueManualRun(ownerEmail: string, scheduleId: string, o: Now & { requireBridge?: boolean } = {}): Promise<ManualRunResult> {
  if (typeof scheduleId !== 'string' || !/^\d{1,18}$/.test(scheduleId) || !ownerEmail) return { kind: 'not_found' }
  const now = nowParam(o)
  return withTx('', null, async (c: DbClient): Promise<ManualRunResult> => {
    await asScheduler(c)
    // the same per-owner lock as create (assertWithinEnvelope), edit and resume: one step per owner
    await c.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [schedulesLockName(ownerEmail)])
    const s = (await c.query(`SELECT status FROM schedules WHERE id = $1::bigint AND owner_email = $2 FOR UPDATE`, [scheduleId, ownerEmail])).rows[0]
    if (!s) return { kind: 'not_found' }
    if (s.status === 'paused_admin') return { kind: 'admin_paused' }
    if (s.status !== 'active') return { kind: 'not_runnable' }
    // the global stop (the admin's envelope switch, the same ENVELOPE_ON as the claim and markDispatching) holds for a manual run; read in this same transaction
    if (!(await c.query(`SELECT ${ENVELOPE_ON} AS on`)).rows[0].on) return { kind: 'schedules_off' }
    // under the offline grant (sched-g-t4) there is no bridge: the owner's grant is checked when the run mints its token, not here
    const b = o.requireBridge === false ? null : (await c.query(`SELECT job_id, state FROM schedule_bridges WHERE owner_email = $1`, [ownerEmail])).rows[0]
    if (o.requireBridge !== false && (!b || b.state !== 'active')) return { kind: 'not_activated' }
    if ((await c.query(`SELECT 1 FROM schedule_runs WHERE schedule_id = $1::bigint AND status IN ${ACTIVE_RUN} LIMIT 1`, [scheduleId])).rows.length) return { kind: 'run_pending' }
    const dispatchId = crypto.randomUUID()
    const run = (
      await c.query(
        `INSERT INTO schedule_runs (schedule_id, owner_email, dispatch_id, trigger, slot_at, status, claimed_at)
         VALUES ($1::bigint, $2, $3::uuid, 'manual', ${NOW(4)}, 'claimed', ${NOW(4)}) RETURNING id::text AS id, slot_at`,
        [scheduleId, ownerEmail, dispatchId, now]
      )
    ).rows[0]
    await c.query(`INSERT INTO schedule_dispatches (id, owner_email, status, claimed_at) VALUES ($1::uuid, $2, 'claimed', ${NOW(3)})`, [dispatchId, ownerEmail, now])
    const slotAt = iso(run.slot_at)
    return { kind: 'queued', dispatch: { dispatchId, ownerEmail, slotAt, bridgeJobId: b ? Number(b.job_id) : null, bridgeState: b ? b.state : null, runs: [{ runId: run.id, scheduleId, slotAt }] } }
  })
}

/**
 * The verification state and code of the given owners' bridges (sched-t7: the admin list's `bridgeState`). The admin identity has no policy on schedule_bridges
 * (a row carries the job id), so this reads as the scheduler identity and selects state and code only: nothing else about a bridge leaves the table.
 */
export async function readBridgeStates(owners: string[]): Promise<Map<string, { state: string; code: string | null }>> {
  const out = new Map<string, { state: string; code: string | null }>()
  if (!owners.length) return out
  return withTx('', null, async (c: DbClient) => {
    await asScheduler(c)
    const r = await c.query(`SELECT owner_email, state, code FROM schedule_bridges WHERE owner_email = ANY($1::text[])`, [owners])
    for (const b of r.rows as Raw[]) out.set(b.owner_email, { state: b.state, code: b.code ?? null })
    return out
  })
}

// ---- dispatch bookkeeping (sched-t3, design-schedules-jobs.md 5.4, 6.1, 6.3) ----------------------------------------------------------------------
// The dispatcher and the watchdog write as the scheduler identity, for ONE dispatch each, named by id and owner. The fire route writes as the owner
// (server/db/scheduleFire.ts).

/**
 * claimed -> dispatched, for the dispatch and its runs, BEFORE run-now (the fire arrives about 2 minutes later and must find it dispatched). False when it is
 * no longer `claimed` (another process took it, or it already failed): the caller does not call Jobs.
 */
export async function markDispatching(dispatchId: string, ownerEmail: string, o: Now = {}): Promise<boolean> {
  if (!UUID_RE.test(dispatchId)) return false
  const now = nowParam(o)
  return withTx('', null, async (c: DbClient) => {
    await asScheduler(c)
    // The transition is conditional on the PERSISTED envelope switch, in the same statement (sched-t7, design 5.5): a claim that committed before an off
    // (possibly on another replica) can no longer reach Jobs once the off is committed. Only a run-now already issued before the off may finish.
    const r = await c.query(
      `UPDATE schedule_dispatches SET status = 'dispatched', dispatched_at = ${NOW(3)}
        WHERE id = $1::uuid AND owner_email = $2 AND status = 'claimed' AND ${ENVELOPE_ON}
          AND EXISTS (SELECT 1 FROM schedule_runs r WHERE r.dispatch_id = schedule_dispatches.id AND r.status = 'claimed') RETURNING id`,
      [dispatchId, ownerEmail, now]
    )
    if (!r.rows.length) {
      // nothing moved: another process took it (nothing more to do), or the envelope is off, and then the claimed runs are released as skipped, never failed
      await c.query(`UPDATE schedule_runs SET status = 'skipped', error_code = 'envelope_off', finished_at = now() WHERE dispatch_id = $1::uuid AND status = 'claimed' AND NOT ${ENVELOPE_ON}`, [dispatchId])
      await c.query(`UPDATE schedule_dispatches SET status = 'expired' WHERE id = $1::uuid AND owner_email = $2 AND status = 'claimed' AND NOT ${ENVELOPE_ON}`, [dispatchId, ownerEmail])
      return false
    }
    await c.query(`UPDATE schedule_runs SET status = 'dispatched', dispatched_at = ${NOW(2)} WHERE dispatch_id = $1::uuid AND status = 'claimed'`, [dispatchId, now])
    return true
  })
}

/** The Jobs run id of the dispatch, for the watchdog's runs/get. Only while it is waiting for its fire. */
export async function recordJobRun(dispatchId: string, ownerEmail: string, jobRunId: number): Promise<void> {
  if (!UUID_RE.test(dispatchId) || !Number.isSafeInteger(jobRunId) || jobRunId <= 0) return
  await withTx('', null, async (c: DbClient) => {
    await asScheduler(c)
    await c.query(`UPDATE schedule_dispatches SET job_run_id = $3::bigint WHERE id = $1::uuid AND owner_email = $2 AND status = 'dispatched'`, [dispatchId, ownerEmail, jobRunId])
  })
}

/**
 * Fails a dispatch that is claimed or dispatched, and its runs, with `code` (each run counted on its schedule). ONE transaction. `pauseOwner` (a permanent
 * code: the owner is inactive, the bridge or the SP's permission is gone) also pauses EVERY active schedule of the owner as the system, in that same
 * transaction. `onlyUnfired` (the watchdog) requires the dispatch to be waiting for its fire. Returns false when nothing was waiting (it fired, or it already
 * failed): then nothing was written.
 */
export async function failScheduleDispatch(
  dispatchId: string,
  ownerEmail: string,
  code: string,
  o: Now & { pauseOwner?: boolean; onlyUnfired?: boolean; failureThreshold?: number } = {}
): Promise<boolean> {
  if (!UUID_RE.test(dispatchId) || !/^[a-z_]{1,48}$/.test(code)) return false
  const now = nowParam(o)
  const threshold = o.failureThreshold ?? DEFAULT_FAILURE_THRESHOLD
  return withTx('', null, async (c: DbClient) => {
    await asScheduler(c)
    const d = await c.query(
      `UPDATE schedule_dispatches SET status = 'failed' WHERE id = $1::uuid AND owner_email = $2 AND status IN ${o.onlyUnfired ? `('dispatched')` : `('claimed', 'dispatched')`} RETURNING id`,
      [dispatchId, ownerEmail]
    )
    if (!d.rows.length) return false
    const runs = await c.query(
      `UPDATE schedule_runs SET status = 'failed', error_code = $2, finished_at = ${NOW(3)} WHERE dispatch_id = $1::uuid AND status IN ${ACTIVE_RUN} RETURNING schedule_id::text`,
      [dispatchId, code, now]
    )
    for (const r of runs.rows) {
      if (!(await applyScheduleOutcome(c, r.schedule_id, { status: 'failed', errorCode: code }, { failureThreshold: threshold, pauseReason: o.pauseOwner ? code : null }, now))) {
        logger.warn('schedule dispatch: a failed run could not be counted on its schedule', { schedule_id: r.schedule_id })
      }
    }
    if (o.pauseOwner) {
      await c.query(
        `UPDATE schedules SET status = 'paused_system', disabled_reason = $2, paused_at = ${NOW(3)}, next_run_at = NULL WHERE owner_email = $1 AND status = 'active'`,
        [ownerEmail, code, now]
      )
    }
    return true
  })
}

/**
 * Releases claimed dispatches the engine will not send because the envelope was switched off while the claim was in flight (sched-t7). The runs become
 * `skipped` with the code `envelope_off` and the dispatches `expired`: the slot is missed, not back-filled (the same as a slot missed during downtime), and
 * nothing is counted as a failure. Only rows still `claimed` change. Returns the number of runs skipped.
 */
export async function skipClaimedDispatches(dispatchIds: string[], code = 'envelope_off'): Promise<number> {
  if (!dispatchIds.length || !/^[a-z_]{1,48}$/.test(code)) return 0
  return withTx('', null, async (c: DbClient) => {
    await asScheduler(c)
    const r = await c.query(
      `UPDATE schedule_runs SET status = 'skipped', error_code = $2, finished_at = now() WHERE dispatch_id = ANY($1::uuid[]) AND status = 'claimed'`,
      [dispatchIds, code]
    )
    await c.query(`UPDATE schedule_dispatches SET status = 'expired' WHERE id = ANY($1::uuid[]) AND status = 'claimed'`, [dispatchIds])
    return r.rowCount ?? 0
  })
}

/**
 * The error CODE of each schedule's latest finished run (sched-t7: the admin list's `lastErrorCode`; null when that run succeeded or none ended). The admin has
 * no policy on schedule_runs (it carries chat and turn ids), so this reads as the scheduler identity and selects the schedule id and the code only; the column
 * is constrained to `^[a-z_]{1,48}$`, so it can never hold message text.
 */
export async function readLastRunErrors(scheduleIds: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  if (!scheduleIds.length) return out
  return withTx('', null, async (c: DbClient) => {
    await asScheduler(c)
    const r = await c.query(
      `SELECT DISTINCT ON (schedule_id) schedule_id::text AS id, error_code FROM schedule_runs
        WHERE schedule_id = ANY($1::bigint[]) AND finished_at IS NOT NULL ORDER BY schedule_id, finished_at DESC, claimed_at DESC`,
      [scheduleIds]
    )
    for (const b of r.rows as Raw[]) if (b.error_code) out.set(b.id, b.error_code)
    return out
  })
}


/**
 * The owners the keep-alive asks (sched-g-t4, §15.15.4): those with at least one ACTIVE schedule, each once, ONE page after the cursor `after` (null = from the start; a page shorter than `limit` means the end, and the caller wraps). Read as the scheduler identity (a grant is
 * owner-only: the app cannot see which grants are stale without being each owner, so the engine asks the owners and each owner's own read answers). Bounded.
 */
export async function listKeepAliveOwners(limit = 500, after: string | null = null): Promise<string[]> {
  const n = Math.max(1, Math.min(10_000, Math.floor(limit)))
  return withTx('', null, async (c: DbClient) => {
    await asScheduler(c)
    const r = await c.query(`SELECT DISTINCT owner_email FROM schedules WHERE status = 'active' AND ($2::text IS NULL OR owner_email > $2::text) ORDER BY owner_email LIMIT $1`, [n, after])
    return (r.rows as Raw[]).map((x) => String(x.owner_email))
  })
}

// ---- the token key ring's rotation leader (sched-g-t1 zero-ops, design-schedules-jobs.md §15.15.4; migration 0056) ----------------------------------------------------

/**
 * Runs `fn` as the rotation LEADER: the scheduler identity (no user) in one transaction that holds pg_try_advisory_xact_lock(APR9). Returns null, without calling fn,
 * when another replica leads. The metadata table (schedule_token_keys) and the owners of schedules (schedules, scheduler read policy) are read and written inside
 * `fn` as this identity; the owners that still carry a key come from aip_sched_key_carriers (a definer function, e-mails only), and a grant row is changed per owner with
 * withTx(owner) by the caller, never from here.
 */
export async function withKeyRotationLeader<T>(fn: (c: DbClient) => Promise<T>): Promise<T | null> {
  return withTx('', null, async (c: DbClient) => {
    await asScheduler(c)
    const lock = await c.query(`SELECT pg_try_advisory_xact_lock($1) AS ok`, [SCHEDULE_KEY_ROTATION_LOCK_KEY])
    if (!lock.rows[0].ok) return null
    return fn(c)
  })
}


/** Whether this database is marked non-prod (app_settings `schedules_non_prod` = true): the only way a LOCAL process may run the schedule engine (server/scheduler/engineGuard.ts). */
export async function readNonProdMarker(): Promise<boolean> {
  return withTx('', null, async (c: DbClient) => {
    await asScheduler(c)
    const r = await c.query(`SELECT value FROM app_settings WHERE key = 'schedules_non_prod'`)
    return r.rows[0]?.value === true
  })
}


/**
 * The admin's envelope as the DATABASE says it, right now (app_settings `schedules_enabled`, true only for an explicit true; absent = off, as the claim reads it). Read as the
 * scheduler identity. This is what a user credential is checked against AT THE MOMENT it is presented (server/scheduler/offlineGrant.ts): never only the process's cache.
 */
export async function readEnvelopePersisted(): Promise<boolean> {
  return withTx('', null, async (c: DbClient) => {
    await asScheduler(c)
    const r = await c.query(`SELECT value FROM app_settings WHERE key = 'schedules_enabled'`)
    return r.rows[0]?.value === true
  })
}
