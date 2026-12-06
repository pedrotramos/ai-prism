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
// Schedules (v2-scope runner-t4, migration 0041). The SAME transaction, advisory lock and global cap also claim the due rows of `schedules` (user schedules inside
// the admin envelope): `claimRuns({ sources: { schedules: true } })`. A schedule whose tools need the user's identity (company data, a personal credential) is
// never run as the app: its due slot becomes ONE `awaiting_user` run (the previous one becomes skipped/not_opened) whose `fallback_reason` comes from the injected
// `resolveRunMode` (T4's default always says on_visit/unsupported). Nothing executes, so no gateway call and no turn_runs row. The guard trigger of 0041 backs it.
// The schedules' own bookkeeping is written here too, because `app.scheduler` is set in this file and nowhere else.
//
// Codes only: an agent_runs.error_code, a disabled_reason and an audit row carry codes and ids, never a message.
import { withTx } from './pool.ts'
import { AGENT_SCHEDULER_LOCK_KEY } from '../lockKeys.ts'
import type { DbClient } from './pool.ts'
import { recordAdminAction, SYSTEM_ACTOR } from '../audit.ts'
import type { AgentDefinition, AgentSchedule } from '../agents/definition.ts'
import { NEUTRAL_RUN_ERRORS } from '../scheduler/run.ts'
import type { ClaimedRun, RunOutcome } from '../scheduler/run.ts'
import type { ClaimedScheduleRun, ScheduleRunOutcome } from '../scheduler/scheduleRun.ts'
import { scheduleJitterMs } from '../scheduler/jitter.ts'

// The advisory-lock key of the claim lives in server/lockKeys.ts (0x41505234, "APR4"), re-exported here.
export { AGENT_SCHEDULER_LOCK_KEY }
/** consecutive transient failures that disable a schedule (design §1.8) */
export const DEFAULT_FAILURE_THRESHOLD = 3
/** claim rounds per tick: a batch of skipped (missed, overlap) agents must not starve the ones behind it */
const MAX_CLAIM_ROUNDS = 50

type Raw = Record<string, any> // any: a pg row
type Now = { now?: Date | null }

// `$n` of the statements below is this expression: the caller's clock when given, else the database's
const NOW = (n: number) => `COALESCE($${n}::timestamptz, now())`
const nowParam = (o?: Now): string | null => (o?.now instanceof Date && Number.isFinite(o.now.getTime()) ? o.now.toISOString() : null)
const isId = (id: unknown): id is string => typeof id === 'string' && /^\d{1,18}$/.test(id)
const iso = (v: unknown): string => (v instanceof Date ? v.toISOString() : String(v))

/** The scheduler identity for the rest of this transaction. The only place app.scheduler is written. */
async function asScheduler(c: DbClient): Promise<void> {
  await c.query(`SELECT set_config('app.scheduler', 'on', true)`)
}

/** Why a data schedule did not run on time (the FeatureReason values of D60.1 that can apply to a schedule, plus tool_not_offline). */
export type FallbackReason = 'unsupported' | 'disabled' | 'feature_off' | 'not_configured' | 'unreachable' | 'not_consented' | 'refused' | 'scope_missing' | 'tool_not_offline'
/** What the claim does with a due schedule that needs the user: wait for her (on_visit, with the reason) or run offline on a stored grant. */
export type RunMode = { mode: 'offline' } | { mode: 'on_visit'; reason: FallbackReason }
export interface ScheduleForMode {
  id: string
  ownerEmail: string
  tools: string[]
  needsUserIdentity: boolean
}
export type ResolveRunMode = (schedule: ScheduleForMode, now: Date) => Promise<RunMode>
/** T4's default: there is no stored grant yet, so a data schedule always waits for its owner. T9 injects the real one. */
export const defaultResolveRunMode: ResolveRunMode = async () => ({ mode: 'on_visit', reason: 'unsupported' })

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
  /** which tables to claim from (default: agents only, as before). The running count and the global cap always span both. */
  sources?: { agents?: boolean; schedules?: boolean }
  /** first slot of a schedule strictly after `after`: the occurrence plus the schedule's own jitter (default) */
  nextSchedule?: (s: AgentSchedule, after: Date, scheduleId: string) => Date
  resolveRunMode?: ResolveRunMode
}

export interface ClaimResult {
  claimed: ClaimedRun[]
  /** the schedule runs to execute (their rows are already `running` with this instance's lease); always set by claimRuns, optional for fakes */
  scheduleRuns?: ClaimedScheduleRun[]
  /** data-schedule slots written as awaiting_user in this tick */
  awaiting?: number
  skipped: number
  locked: boolean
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
export async function claimRuns(o: ClaimOptions): Promise<ClaimResult & { scheduleRuns: ClaimedScheduleRun[]; awaiting: number }> {
  const now = nowParam(o)
  const threshold = o.failureThreshold ?? DEFAULT_FAILURE_THRESHOLD
  const srcAgents = o.sources?.agents ?? true
  const srcSchedules = o.sources?.schedules ?? false
  return withTx('', null, async (c: DbClient) => {
    await asScheduler(c)
    const lock = await c.query(`SELECT pg_try_advisory_xact_lock($1) AS ok`, [AGENT_SCHEDULER_LOCK_KEY])
    if (!lock.rows[0].ok) return { claimed: [], scheduleRuns: [], awaiting: 0, skipped: 0, locked: true }

    if (srcAgents) await recoverIn(c, now, threshold)
    if (srcSchedules) await recoverSchedulesIn(c, now, threshold)
    // the database's "now", read once: the same instant for every slot decision of this tick
    const at = (await c.query(`SELECT ${NOW(1)} AS now`, [now])).rows[0].now as Date
    const claimed: ClaimedRun[] = []
    const scheduleRuns: ClaimedScheduleRun[] = []
    let awaiting = 0
    let skipped = 0

    // a queued manual run whose agent is no longer approved under the same hash can never start: close it, so it
    // does not hold the agent's one active slot
    const dead = !srcAgents ? { rows: [] as Raw[] } : await c.query(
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

    // the global cap spans both tables, whichever sources this tick claims from
    const running = (await c.query(`SELECT (SELECT count(*) FROM agent_runs WHERE status = 'running')::int + (SELECT count(*) FROM schedule_runs WHERE status = 'running')::int AS n`)).rows[0].n as number
    let room = Math.max(0, Math.min(Math.floor(o.limit), Math.floor(o.globalCap) - running))

    const lease = `${NOW(1)} + make_interval(secs => $2::double precision / 1000)`
    // ---- queued manual runs ("run now"): the oldest first ----
    if (srcAgents && room > 0) {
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
    for (let round = 0; srcAgents && room > 0 && round < MAX_CLAIM_ROUNDS; round++) {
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
    if (srcSchedules) {
      const r = await claimSchedulesIn(c, { now, at, room, o })
      scheduleRuns.push(...r.runs)
      awaiting += r.awaiting
      skipped += r.skipped
    }
    return { claimed, scheduleRuns, awaiting, skipped, locked: false }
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
 * When the scheduler next has something to do: the earliest next_run_at of an enabled agent or an active schedule (both tables), "now" while a manual run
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
         (SELECT min(lease_expires_at) FROM agent_runs WHERE status = 'running'),
         (SELECT min(next_run_at) FROM schedules WHERE status = 'active'),
         (SELECT ${NOW(1)} WHERE EXISTS (SELECT 1 FROM schedule_runs WHERE status = 'queued' AND trigger = 'manual')),
         (SELECT min(lease_expires_at) FROM schedule_runs WHERE status = 'running')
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


// ============================================================================================================
// User schedules (migration 0041). Everything below runs on the scheduler identity, in the claim's transaction or its own.
// ============================================================================================================

/** The schedule's counters and the run's audit row, for one finished run. Same rules as applyOutcome (agents); false when the scheduler cannot see the schedule. */
async function applyScheduleOutcome(
  c: DbClient,
  scheduleId: string,
  out: Pick<ScheduleRunOutcome, 'status' | 'errorCode'> & { sessionId?: string | null; costUsd?: number | null },
  o: { disable: boolean; failureThreshold: number; runId?: string; trigger?: string },
  now: string | null
): Promise<boolean> {
  const success = out.status === 'succeeded'
  const neutral = out.status === 'cancelled' || (out.errorCode != null && NEUTRAL_RUN_ERRORS.has(out.errorCode))
  const counts = !success && !neutral
  const off = `($4::boolean OR ($3::boolean AND consecutive_failures + 1 >= $5::int))`
  const r = await c.query(
    `UPDATE schedules SET
        last_run_at = ${NOW(10)}, last_run_status = $7::text, last_run_session_id = COALESCE($8::bigint, last_run_session_id),
        run_count = run_count + 1,
        total_cost_usd = total_cost_usd + COALESCE($9::numeric, 0), priced_runs = priced_runs + CASE WHEN $9::numeric IS NULL THEN 0 ELSE 1 END,
        consecutive_failures = CASE WHEN $2::boolean THEN 0 WHEN $3::boolean THEN consecutive_failures + 1 ELSE consecutive_failures END,
        disabled_reason = CASE WHEN status <> 'disabled' AND ${off} THEN $6::text ELSE disabled_reason END,
        next_run_at = CASE WHEN ${off} THEN NULL ELSE next_run_at END,
        status = CASE WHEN ${off} THEN 'disabled' ELSE status END
      WHERE id = $1::bigint
      RETURNING status`,
    [scheduleId, success, counts, o.disable, o.failureThreshold, out.errorCode, out.status, out.sessionId ?? null, out.costUsd ?? null, now]
  )
  if (!r.rows[0]) return false
  await recordAdminAction(c, SYSTEM_ACTOR, {
    action: 'schedule.run.finish',
    target: `schedule:${scheduleId}`,
    details: { runId: o.runId ?? null, trigger: o.trigger ?? null, status: out.status, errorCode: out.errorCode, disabled: r.rows[0].status === 'disabled' },
  })
  return true
}

/** Fails the schedule runs whose lease has run out and counts each as a transient failure. Never re-run. */
async function recoverSchedulesIn(c: DbClient, now: string | null, failureThreshold: number): Promise<number> {
  const r = await c.query(
    `UPDATE schedule_runs SET status = 'failed', error_code = 'lease_expired', finished_at = ${NOW(1)}, lease_expires_at = NULL
      WHERE status = 'running' AND lease_expires_at <= ${NOW(1)}
      RETURNING id::text, schedule_id::text, trigger`,
    [now]
  )
  for (const row of r.rows) {
    await applyScheduleOutcome(c, row.schedule_id, { status: 'failed', errorCode: 'lease_expired' }, { disable: false, failureThreshold, runId: row.id, trigger: row.trigger }, now)
  }
  return r.rows.length
}

type ScheduleRow = { id: string; owner_email: string; cadence: AgentSchedule; tools: string[]; model: string | null; needs_user_identity: boolean; next_run_at: Date }
const defaultNextSchedule = (next: ClaimOptions['next']) => (s: AgentSchedule, after: Date, id: string) => new Date(next(s, after).getTime() + scheduleJitterMs(id))

/**
 * Claims the due schedules inside the claim's transaction. Non-data schedules become `running` rows (one per slot, up to `room`); a schedule that needs the
 * user's identity becomes ONE `awaiting_user` row and consumes no room. The rules of the agents' claim apply: more than `graceMs` late is one
 * skipped/missed, an active run makes the slot skipped/overlap, and the next slot counts from now (missed occurrences collapse).
 */
async function claimSchedulesIn(
  c: DbClient,
  a: { now: string | null; at: Date; room: number; o: ClaimOptions }
): Promise<{ runs: ClaimedScheduleRun[]; awaiting: number; skipped: number }> {
  const { now, at, o } = a
  let room = a.room
  const runs: ClaimedScheduleRun[] = []
  let awaiting = 0
  let skipped = 0
  const nextFor = o.nextSchedule ?? defaultNextSchedule(o.next)
  const resolve = o.resolveRunMode ?? defaultResolveRunMode
  // statement parameters used by every insert below: $1 schedule, $2 owner, $3 slot, $4 instance, $5 the caller's now, $6 the lease in ms
  const nowAt = `COALESCE($5::timestamptz, now())`
  const lease = `${nowAt} + make_interval(secs => $6::double precision / 1000)`

  // one `awaiting_user` row for a data schedule's slot; the previous one (never opened) becomes skipped/not_opened first. `offline` asks the resolver; the guard of
  // 0041 rejects every user_offline run until T9, so the attempt (under a savepoint) falls back to awaiting_user/refused.
  const await_ = async (s: ScheduleRow, slot: Date, trigger: 'schedule' | 'manual', existingRunId?: string): Promise<'awaiting' | 'run' | 'none'> => {
    for (const old of (
      await c.query(
        `UPDATE schedule_runs SET status = 'skipped', error_code = 'not_opened', finished_at = ${NOW(1)}
          WHERE schedule_id = $2::bigint AND status = 'awaiting_user' ${existingRunId ? 'AND id <> $3::bigint' : 'AND $3::text IS NULL'} RETURNING id::text`,
        [now, s.id, existingRunId ?? null]
      )
    ).rows) {
      skipped++
      await recordAdminAction(c, SYSTEM_ACTOR, { action: 'schedule.run.skip', target: `schedule:${s.id}`, details: { runId: old.id, reason: 'not_opened' } })
    }
    const mode = await resolve({ id: s.id, ownerEmail: s.owner_email, tools: s.tools, needsUserIdentity: true }, at)
    let reason: FallbackReason = mode.mode === 'on_visit' ? mode.reason : 'refused'
    if (mode.mode === 'offline' && room > 0) {
      await c.query('SAVEPOINT offline_try')
      try {
        const r = existingRunId
          ? await c.query(
              `UPDATE schedule_runs SET status = 'running', run_as = 'user_offline', lease_owner = $2, lease_expires_at = COALESCE($3::timestamptz, now()) + make_interval(secs => $4::double precision / 1000),
                      started_at = COALESCE($3::timestamptz, now()) WHERE id = $1::bigint RETURNING id::text`,
              [existingRunId, o.instanceId, now, o.leaseMs]
            )
          : await c.query(
              `INSERT INTO schedule_runs (schedule_id, owner_email, trigger, slot_at, status, run_as, lease_owner, lease_expires_at, started_at)
               VALUES ($1::bigint, $2, $7, $3::timestamptz, 'running', 'user_offline', $4, ${lease}, ${nowAt}) ON CONFLICT DO NOTHING RETURNING id::text`,
              [s.id, s.owner_email, slot, o.instanceId, now, o.leaseMs, trigger]
            )
        await c.query('RELEASE SAVEPOINT offline_try')
        if (r.rows[0]) {
          room--
          runs.push({ runId: r.rows[0].id, scheduleId: s.id, ownerEmail: s.owner_email, trigger, slotAt: iso(slot), cadence: s.cadence, tools: s.tools, model: s.model, needsUserIdentity: true, instanceId: o.instanceId, runAs: 'user_offline' })
          await recordAdminAction(c, SYSTEM_ACTOR, { action: 'schedule.run.start', target: `schedule:${s.id}`, details: { runId: r.rows[0].id, trigger, slotAt: iso(slot), runAs: 'user_offline' } })
          return 'run'
        }
        return 'none'
      } catch {
        await c.query('ROLLBACK TO SAVEPOINT offline_try')
        await c.query('RELEASE SAVEPOINT offline_try')
        reason = 'refused'
      }
    }
    const r = existingRunId
      ? await c.query(`UPDATE schedule_runs SET status = 'awaiting_user', run_as = 'app_sp', fallback_reason = $2 WHERE id = $1::bigint RETURNING id::text`, [existingRunId, reason])
      : await c.query(
          `INSERT INTO schedule_runs (schedule_id, owner_email, trigger, slot_at, status, run_as, fallback_reason)
           VALUES ($1::bigint, $2, $3, $4::timestamptz, 'awaiting_user', 'app_sp', $5) ON CONFLICT DO NOTHING RETURNING id::text`,
          [s.id, s.owner_email, trigger, slot, reason]
        )
    if (!r.rows[0]) return 'none'
    awaiting++
    await recordAdminAction(c, SYSTEM_ACTOR, { action: 'schedule.run.await', target: `schedule:${s.id}`, details: { runId: r.rows[0].id, trigger, slotAt: iso(slot), fallbackReason: reason } })
    return 'awaiting'
  }

  // ---- queued manual runs ("run now") ----
  const queued = await c.query(
    `SELECT r.id::text AS run_id, r.slot_at, s.id::text AS id, s.owner_email, s.cadence, s.tools, s.model, s.needs_user_identity
       FROM schedule_runs r JOIN schedules s ON s.id = r.schedule_id
      WHERE r.status = 'queued' AND r.trigger = 'manual' ORDER BY r.id FOR UPDATE OF r SKIP LOCKED LIMIT 100`
  )
  for (const q of queued.rows) {
    const s = q as unknown as ScheduleRow
    if (q.needs_user_identity) {
      await await_(s, q.slot_at, 'manual', q.run_id)
      continue
    }
    if (room <= 0) continue
    const r = await c.query(
      `UPDATE schedule_runs SET status = 'running', lease_owner = $2, lease_expires_at = COALESCE($3::timestamptz, now()) + make_interval(secs => $4::double precision / 1000),
              started_at = COALESCE($3::timestamptz, now()) WHERE id = $1::bigint RETURNING id::text`,
      [q.run_id, o.instanceId, now, o.leaseMs]
    )
    if (!r.rows[0]) continue
    room--
    runs.push({ runId: q.run_id, scheduleId: q.id, ownerEmail: q.owner_email, trigger: 'manual', slotAt: iso(q.slot_at), cadence: q.cadence, tools: q.tools ?? [], model: q.model ?? null, needsUserIdentity: false, instanceId: o.instanceId })
    await recordAdminAction(c, SYSTEM_ACTOR, { action: 'schedule.run.start', target: `schedule:${q.id}`, details: { runId: q.run_id, trigger: 'manual', slotAt: iso(q.slot_at) } })
  }

  // ---- due schedules ----
  for (let round = 0; round < MAX_CLAIM_ROUNDS; round++) {
    const due = await c.query(
      `SELECT s.id::text AS id, s.owner_email, s.cadence, s.tools, s.model, s.needs_user_identity, s.next_run_at
         FROM schedules s
        WHERE s.status = 'active' AND s.next_run_at <= ${NOW(1)} AND (s.needs_user_identity OR $2::int > 0)
        ORDER BY s.next_run_at, s.id
        FOR UPDATE OF s SKIP LOCKED LIMIT 50`,
      [now, room]
    )
    if (!due.rows.length) break
    for (const s of due.rows as ScheduleRow[]) {
      if (!s.needs_user_identity && room <= 0) continue // no room: it stays due, untouched
      const slot = s.next_run_at
      let nextAt: Date
      try {
        nextAt = nextFor(s.cadence, at, s.id)
        if (!(nextAt instanceof Date) || !Number.isFinite(nextAt.getTime())) throw new Error('no next occurrence')
      } catch {
        // a cadence the code cannot compute never comes due: stop it, with a code the owner sees
        await c.query(`UPDATE schedules SET status = 'disabled', next_run_at = NULL, disabled_reason = 'invalid_schedule' WHERE id = $1::bigint`, [s.id])
        await recordAdminAction(c, SYSTEM_ACTOR, { action: 'schedule.run.skip', target: `schedule:${s.id}`, details: { trigger: 'schedule', reason: 'invalid_schedule' } })
        skipped++
        continue
      }
      const skip = async (reason: 'missed' | 'overlap') => {
        const r = await c.query(
          `INSERT INTO schedule_runs (schedule_id, owner_email, trigger, slot_at, status, run_as, error_code, started_at, finished_at)
           VALUES ($1::bigint, $2, 'schedule', $3::timestamptz, 'skipped', 'app_sp', $4, ${NOW(5)}, ${NOW(5)}) ON CONFLICT DO NOTHING RETURNING id::text`,
          [s.id, s.owner_email, slot, reason, now]
        )
        if (r.rows[0]) {
          skipped++
          await recordAdminAction(c, SYSTEM_ACTOR, { action: 'schedule.run.skip', target: `schedule:${s.id}`, details: { runId: r.rows[0].id, trigger: 'schedule', reason, slotAt: iso(slot) } })
        }
      }
      if (at.getTime() - slot.getTime() > o.graceMs) {
        await skip('missed')
      } else if ((await c.query(`SELECT 1 FROM schedule_runs WHERE schedule_id = $1::bigint AND status IN ('queued', 'running') LIMIT 1`, [s.id])).rows.length) {
        await skip('overlap')
      } else if (s.needs_user_identity) {
        await await_(s, slot, 'schedule')
      } else {
        const r = await c.query(
          `INSERT INTO schedule_runs (schedule_id, owner_email, trigger, slot_at, status, run_as, lease_owner, lease_expires_at, started_at)
           VALUES ($1::bigint, $2, 'schedule', $3::timestamptz, 'running', 'app_sp', $4, ${lease}, ${nowAt}) ON CONFLICT DO NOTHING RETURNING id::text`,
          [s.id, s.owner_email, slot, o.instanceId, now, o.leaseMs]
        )
        // no row: the slot (or an active run) is already taken: the constraint won, there is nothing to execute
        if (r.rows[0]) {
          room--
          runs.push({ runId: r.rows[0].id, scheduleId: s.id, ownerEmail: s.owner_email, trigger: 'schedule', slotAt: iso(slot), cadence: s.cadence, tools: s.tools ?? [], model: s.model ?? null, needsUserIdentity: false, instanceId: o.instanceId })
          await recordAdminAction(c, SYSTEM_ACTOR, { action: 'schedule.run.start', target: `schedule:${s.id}`, details: { runId: r.rows[0].id, trigger: 'schedule', slotAt: iso(slot) } })
        }
      }
      // N missed occurrences collapse into this one: the next slot counts from now, never from the old slot
      await c.query(`UPDATE schedules SET next_run_at = $2::timestamptz WHERE id = $1::bigint`, [s.id, nextAt])
    }
  }
  return { runs, awaiting, skipped }
}

/** The lease heartbeat of a schedule run, as the run's owner. False when the run is no longer this holder's. */
export async function renewScheduleLease(ownerEmail: string, runId: string, instanceId: string, leaseMs: number, o: Now = {}): Promise<boolean> {
  if (!isId(runId)) return false
  const now = nowParam(o)
  return withTx(ownerEmail, null, async (c: DbClient) => {
    const r = await c.query(
      `UPDATE schedule_runs SET lease_expires_at = ${NOW(5)} + make_interval(secs => $4::double precision / 1000)
        WHERE id = $1::bigint AND owner_email = $2 AND lease_owner = $3 AND status = 'running'`,
      [runId, ownerEmail, instanceId, leaseMs, now]
    )
    return (r.rowCount ?? 0) > 0
  })
}

/** What finishScheduleRun applies to the schedule in the same transaction as the run's terminal row. */
export interface ScheduleBookkeeping {
  scheduleId: string
  disable: boolean
  failureThreshold: number
  trigger?: string
}

/**
 * Writes a schedule run's outcome as the owner, only while this instance still holds the run (a recovered holder gets false and writes NOTHING), then the
 * schedule's counters, cost and auto-disable under the scheduler identity, in the SAME transaction. Codes and ids only.
 */
export async function finishScheduleRun(
  ownerEmail: string,
  runId: string,
  instanceId: string,
  out: ScheduleRunOutcome,
  o: Now & { bookkeeping?: ScheduleBookkeeping } = {}
): Promise<boolean> {
  if (!isId(runId)) return false
  const now = nowParam(o)
  return withTx(ownerEmail, null, async (c: DbClient) => {
    const r = await c.query(
      `UPDATE schedule_runs SET status = $4, error_code = $5, finished_at = ${NOW(12)}, lease_expires_at = NULL,
              session_id = $6::bigint, message_id = $7::bigint, cost_usd = $8::numeric, unpriced = $9, tool_names = $10::text[], turn_run_id = $11::uuid
        WHERE id = $1::bigint AND owner_email = $2 AND lease_owner = $3 AND status = 'running'`,
      [runId, ownerEmail, instanceId, out.status, out.errorCode, out.sessionId, out.messageId, out.costUsd, out.unpriced === true, out.toolNames ?? [], out.turnRunId ?? null, now]
    )
    if ((r.rowCount ?? 0) === 0) return false
    const b = o.bookkeeping
    if (b && isId(b.scheduleId)) {
      await c.query(`SELECT set_config('app.user_email', '', true)`)
      await asScheduler(c)
      await applyScheduleOutcome(c, b.scheduleId, out, { disable: b.disable, failureThreshold: b.failureThreshold, runId, trigger: b.trigger }, now)
    }
    return true
  })
}
