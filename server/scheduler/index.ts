// The agent scheduler (W4-4c, design §1.4, §1.8, §1.9; ADR-0018): the timer, the claim loop and the run wiring.
//
// Every app process runs one (when AGENTS_ENABLED=1). A tick asks the database for work in ONE short claim
// transaction (server/db/agentScheduler.ts: advisory xact lock, expired leases failed, due slots turned into `running`
// rows with a lease), the transaction commits, and only then do the claimed runs execute through executeAgentRun with
// the lease heartbeat wired (renewLease). The outcome is written as the owner (finishRun, guarded by the lease holder)
// and the agent's failure counter and auto-disable are applied (recordRunOutcome). Two processes claim the same slot
// at most once, and a process that dies leaves a run that the next tick of any process fails as lease_expired; it is
// never run again.
//
// The timer: armed for min(the next due time, now + the in-process max sleep) and unref'd, so it never keeps the process alive.
// `kick()` (and the in-process notifyAgentsChanged signal from the routes) only RE-ARMS it; it never claims on its own.
// The process clock arms timers and nothing else: what is due, late or expired is decided by the database's clock.
//
// D52 (v2-scope runner-t4): THE DATABASE MAY SUSPEND. The scheduler keeps the next due time (agents AND user schedules) in memory and the timer fires for it; a
// wake-up with nothing due (the max sleep) re-arms from memory and makes ZERO queries. The database is touched only
//   - once on boot (the first timer reads the earliest due time),
//   - when this replica changes a schedule (kick: create, edit, pause, resume, delete: a user is acting, so it is awake anyway),
//   - when something is due (the tick: settings + one claim, then the next due time),
//   - and on a LAZY refresh a request triggers (`onMaintenanceTouch`, at most once per `refreshMs`): that is how a schedule created on ANOTHER replica reaches
//     this one. Trade-off: a replica nobody uses learns of such a schedule only when somebody uses the app (or it restarts); the replica that created the
//     schedule fires it on time. No LISTEN connection is ever held, so an idle app keeps no database busy.
import { claimRuns, earliestNextRunAt, finishRun, finishScheduleRun, recordRunOutcome, renewLease, renewScheduleLease, defaultResolveRunMode, DEFAULT_FAILURE_THRESHOLD } from '../db/agentScheduler.ts'
import type { ClaimOptions, ClaimResult, ResolveRunMode } from '../db/agentScheduler.ts'
import { readAgentSettings } from '../db/agents.ts'
import { readScheduleSettings } from '../db/schedules.ts'
import { onAgentsChanged } from '../agents/events.ts'
import { nextOccurrence } from '../agents/schedule.ts'
import { onMaintenanceTouch } from '../maintenance.ts'
import { withSpan } from '../telemetry.ts'
import { logger } from '../log.ts'
import { executeAgentRun, PERMANENT_RUN_ERRORS } from './run.ts'
import type { ClaimedRun, RunOutcome } from './run.ts'
import { executeScheduleRun, SCHEDULE_PERMANENT_ERRORS } from './scheduleRun.ts'
import type { ClaimedScheduleRun, ScheduleRunOutcome } from './scheduleRun.ts'

type Logger = { info(msg: string, fields?: Record<string, unknown>): unknown; warn(msg: string, fields?: Record<string, unknown>): unknown }

/** Every database call the scheduler makes, so a test can count or replace them. */
export interface SchedulerDb {
  readSettings: () => Promise<{ enabled: boolean; maxRunCostUsd: number; approvalDays: number }>
  /** the admin's envelope for user schedules (off by default) */
  readScheduleSettings: () => Promise<{ enabled: boolean; maxRunCostUsd: number }>
  claimRuns: (o: ClaimOptions) => Promise<ClaimResult>
  earliestNextRunAt: typeof earliestNextRunAt
  renewLease: typeof renewLease
  renewScheduleLease: typeof renewScheduleLease
  finishRun: typeof finishRun
  finishScheduleRun: typeof finishScheduleRun
  recordRunOutcome: typeof recordRunOutcome // kept for callers outside a run; a run's own bookkeeping goes through finishRun
}

export interface AgentSchedulerOptions {
  env?: Record<string, string | undefined>
  instanceId?: string
  now?: () => number
  setTimer?: (fn: () => unknown, ms: number) => unknown
  clearTimer?: (h: unknown) => void
  maxSleepMs?: number
  firstDelayMs?: number
  concurrency?: number
  globalCap?: number
  leaseMs?: number
  heartbeatMs?: number
  graceMs?: number
  timeoutMs?: number
  failureThreshold?: number
  execute?: typeof executeAgentRun
  executeSchedule?: typeof executeScheduleRun
  /** what the claim does with a due data schedule (T4: always on_visit/unsupported; T9 injects the grant-aware one) */
  resolveRunMode?: ResolveRunMode
  /** a request refreshes the due time at most this often (default 5 min); 0 disables the refresh */
  refreshMs?: number
  log?: Logger
  /** the longest stop() waits for in-flight runs to settle (default 10 s) */
  stopTimeoutMs?: number
  /** database seam (tests) */
  db?: Partial<SchedulerDb>
}

export const SCHEDULER_DEFAULTS = Object.freeze({
  maxSleepMs: 15 * 60_000,
  firstDelayMs: 60_000,
  concurrency: 2,
  globalCap: 4,
  leaseMs: 120_000,
  heartbeatMs: 30_000,
  graceMs: 60 * 60_000,
  timeoutMs: 10 * 60_000,
  failureThreshold: DEFAULT_FAILURE_THRESHOLD,
  stopTimeoutMs: 10_000,
  refreshMs: 5 * 60_000,
})
/** a due schedule fires after this much, never in a hot loop */
const MIN_REARM_MS = 250
/** after a failed tick, and while every slot is busy: look again soon, never after the whole max sleep */
const RETRY_MS = 60_000
const BUSY_RECHECK_MS = 30_000
/** finishing a run (one transaction) is tried this many times, FINISH_RETRY_MS x attempt apart */
const FINISH_ATTEMPTS = 3
const FINISH_RETRY_MS = 50

const intFrom = (v: string | undefined, min: number, max: number): number | undefined => {
  const n = Number(v)
  return v !== undefined && v !== '' && Number.isInteger(n) && n >= min && n <= max ? n : undefined
}

/** A run that threw out of executeAgentRun: a code, never the message. */
const CRASHED: RunOutcome = { status: 'failed', errorCode: 'gateway_error', sessionId: null, messageId: null, costUsd: null, unpriced: false, toolNames: [] }

/**
 * null unless env.AGENTS_ENABLED === '1' (no timer, no SQL). Timers are unref'd. With the env on and the admin's
 * setting (app_settings.agents_enabled) off, the timer only reads that setting at each wake-up, so an admin switching
 * it on needs no restart. stop(): no new claims, aborts in-flight runs (they finish as cancelled/'shutdown'), and
 * resolves when they settle (bounded, 10 s by default).
 */
export function startAgentScheduler(o: AgentSchedulerOptions = {}): { stop(): Promise<void>; kick(): void } | null {
  const env = o.env ?? process.env
  if (env.AGENTS_ENABLED !== '1') return null

  const D = SCHEDULER_DEFAULTS
  const now = o.now ?? (() => Date.now())
  const setTimer = o.setTimer ?? ((fn: () => unknown, ms: number) => setTimeout(fn, ms))
  const clearTimer = o.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>))
  const log = o.log ?? logger
  const execute = o.execute ?? executeAgentRun
  const executeSchedule = o.executeSchedule ?? executeScheduleRun
  const resolveRunMode = o.resolveRunMode ?? defaultResolveRunMode
  const refreshMs = o.refreshMs ?? D.refreshMs
  const instanceId = o.instanceId ?? `${process.pid}-${Math.random().toString(36).slice(2, 10)}`
  const maxSleepMs = o.maxSleepMs ?? intFrom(env.AGENT_SCHEDULER_MAX_SLEEP_MS, 1000, 24 * 3600_000) ?? D.maxSleepMs
  const firstDelayMs = o.firstDelayMs ?? D.firstDelayMs
  // the cross-process cap is the design's fixed 4 (an option for tests only); a process never exceeds it either
  const globalCap = o.globalCap ?? D.globalCap
  const concurrency = Math.min(o.concurrency ?? intFrom(env.AGENTS_MAX_CONCURRENT_RUNS, 1, 20) ?? D.concurrency, globalCap)
  const leaseMs = o.leaseMs ?? D.leaseMs
  const heartbeatMs = o.heartbeatMs ?? D.heartbeatMs
  const graceMs = o.graceMs ?? D.graceMs
  const timeoutMs = o.timeoutMs ?? intFrom(env.AGENT_RUN_TIMEOUT_MS, 1000, 3600_000) ?? D.timeoutMs
  const failureThreshold = o.failureThreshold ?? D.failureThreshold
  const stopTimeoutMs = o.stopTimeoutMs ?? D.stopTimeoutMs
  const db: SchedulerDb = {
    readSettings: () => readAgentSettings('', null),
    readScheduleSettings: () => readScheduleSettings('', null),
    claimRuns,
    earliestNextRunAt,
    renewLease,
    renewScheduleLease,
    finishRun,
    finishScheduleRun,
    recordRunOutcome,
    ...o.db,
  }

  let stopped = false
  let handle: unknown = null
  let generation = 0 // a re-arm that lost the race to a newer one drops its result
  let ticking: Promise<void> | null = null
  // D52: the next due time, in memory (ms since the epoch, the database's value); null = nothing known to be due
  let nextDueAt: number | null = null
  let bootPending = true // the first wake-up reads the earliest due time and nothing else
  let lastRefreshAt = Number.NEGATIVE_INFINITY // the process clock, only to rate-limit the lazy refresh
  const inflight = new Map<string, { controller: AbortController; done: Promise<void> }>()

  const disarm = () => {
    if (handle !== null) clearTimer(handle)
    handle = null
  }
  const arm = (ms: number) => {
    disarm()
    if (stopped) return
    const h = setTimer(() => void onTimer(), Math.max(0, Math.round(ms)))
    ;(h as { unref?: () => unknown } | null)?.unref?.()
    handle = h
  }

  // how long to sleep from the due time in memory: no query
  const sleepMs = (): number => (nextDueAt == null ? maxSleepMs : Math.min(maxSleepMs, Math.max(MIN_REARM_MS, nextDueAt - now())))

  // the timer fired: the first one reads the earliest due time; one with something due claims; any other (the max sleep) is a wake-up with NO query
  function onTimer(): Promise<void> {
    if (stopped) return Promise.resolve()
    if (bootPending) return rearm()
    if (nextDueAt != null && now() >= nextDueAt) return tick()
    generation++
    arm(sleepMs())
    return Promise.resolve()
  }

  // arms the timer for the earliest thing to do (capped at the max sleep); a read failure retries soon
  async function rearm(): Promise<void> {
    if (stopped) return
    bootPending = false
    const mine = ++generation
    let ms: number
    if (inflight.size >= concurrency) {
      ms = Math.min(maxSleepMs, BUSY_RECHECK_MS) // every slot busy: a finishing run re-arms sooner
    } else {
      try {
        const at = await db.earliestNextRunAt()
        if (mine !== generation || stopped) return
        lastRefreshAt = now()
        nextDueAt = at ? at.getTime() : null
        ms = sleepMs()
      } catch (e) {
        if (mine !== generation || stopped) return
        log.warn('agent scheduler: could not read the next run time', { err: e })
        ms = Math.min(maxSleepMs, RETRY_MS)
      }
    }
    if (mine !== generation) return
    arm(ms)
  }

  function tick(): Promise<void> {
    if (stopped) return Promise.resolve()
    if (ticking) return ticking // one claim at a time in this process
    ticking = (async () => {
      let next: 'rearm' | number = 'rearm'
      try {
        const [settings, schedSettings] = await Promise.all([db.readSettings(), db.readScheduleSettings()])
        if (stopped) return
        if (!settings.enabled && !schedSettings.enabled) {
          // both switches are off: nothing to claim. Forget the due time (it would fire again at once) and sleep the max sleep with no query; an admin
          // switching one on kicks this replica, and the lazy refresh brings the others back
          nextDueAt = null
          next = maxSleepMs
        } else {
          const limit = Math.max(0, concurrency - inflight.size)
          const r = await withSpan('agent.claim', {}, async (span) => {
            const res = await db.claimRuns({
              instanceId, limit, globalCap, leaseMs, graceMs, next: nextOccurrence, failureThreshold,
              sources: { agents: settings.enabled, schedules: schedSettings.enabled },
              resolveRunMode,
            })
            span.setAttribute('claimed', res.claimed.length + (res.scheduleRuns?.length ?? 0))
            span.setAttribute('skipped', res.skipped)
            span.setAttribute('locked', res.locked)
            return res
          })
          const scheduleRuns = r.scheduleRuns ?? []
          if (r.claimed.length || scheduleRuns.length || r.skipped || r.awaiting) {
            log.info(`agent scheduler: claimed ${r.claimed.length} agent runs and ${scheduleRuns.length} schedule runs, ${r.awaiting ?? 0} waiting for their owners, skipped ${r.skipped}`, {
              claimed: r.claimed.length, schedule_runs: scheduleRuns.length, awaiting: r.awaiting ?? 0, skipped: r.skipped,
            })
          }
          for (const run of r.claimed) startRun(run, settings.maxRunCostUsd)
          for (const run of scheduleRuns) startScheduleRun(run, schedSettings.maxRunCostUsd)
        }
      } catch (e) {
        log.warn('agent scheduler: tick failed', { err: e })
        next = Math.min(maxSleepMs, RETRY_MS)
      } finally {
        ticking = null
      }
      if (typeof next === 'number') {
        generation++
        arm(next)
      } else {
        await rearm()
      }
    })()
    return ticking
  }

  // One claimed run, to the end: execute, write the outcome as the owner, apply the agent's bookkeeping.
  function startRun(run: ClaimedRun, maxRunCostUsd: number) {
    const controller = new AbortController()
    if (stopped) controller.abort('shutdown') // claimed while stop() landed: it ends as cancelled, never left running
    const done = (async () => {
      let out: RunOutcome
      try {
        out = await withSpan('agent.run', { 'agent.id': run.agentId, 'run.id': run.runId, trigger: run.trigger }, async (span) => {
          const res = await execute(run, {
            signal: controller.signal,
            maxRunCostUsd,
            timeoutMs,
            deps: { renewLease: (r: ClaimedRun) => db.renewLease(r.ownerEmail, r.runId, instanceId, leaseMs), heartbeatMs },
          })
          span.setAttribute('status', res.status)
          if (res.errorCode) span.setAttribute('error_code', res.errorCode)
          return res
        })
      } catch (e) {
        log.warn('agent scheduler: a run threw', { agent_id: run.agentId, run_id: run.runId, err: e })
        out = CRASHED
      }
      try {
        const disable = out.errorCode != null && PERMANENT_RUN_ERRORS.has(out.errorCode)
        // ONE transaction: the terminal row and the agent's bookkeeping commit together or not at all. A failure is
        // retried a few times; if it persists the row stays `running` (nothing was written) and the next tick of any
        // process fails it as lease_expired, which is itself counted.
        let written = false
        for (let attempt = 1; ; attempt++) {
          try {
            written = await db.finishRun(run.ownerEmail, run.runId, instanceId, out, {
              bookkeeping: { agentId: run.agentId, disable, failureThreshold, trigger: run.trigger },
            })
            break
          } catch (e) {
            if (attempt >= FINISH_ATTEMPTS) throw e
            log.warn('agent scheduler: finishing a run failed, retrying', { agent_id: run.agentId, run_id: run.runId, attempt, err: e })
            await new Promise((res) => setTimeout(res, FINISH_RETRY_MS * attempt))
          }
        }
        if (!written) {
          // the lease was recovered (or the agent deleted) while this holder ran: the recovery already counted the failure
          log.warn('agent scheduler: run finished after losing its lease', { agent_id: run.agentId, run_id: run.runId })
          return
        }
        log.info(`agent scheduler: run ${out.status}`, { agent_id: run.agentId, run_id: run.runId, status: out.status, error_code: out.errorCode, disabled: disable })
      } catch (e) {
        log.warn('agent scheduler: could not record a run outcome', { agent_id: run.agentId, run_id: run.runId, err: e })
      }
    })()
    inflight.set(`a:${run.runId}`, { controller, done })
    void done.finally(() => {
      inflight.delete(`a:${run.runId}`)
      if (!stopped) void rearm() // a slot is free again
    })
  }

  // One claimed schedule run, to the end: execute (as the app), write the outcome as the owner, apply the schedule's bookkeeping. Same shape as startRun.
  function startScheduleRun(run: ClaimedScheduleRun, maxRunCostUsd: number) {
    const controller = new AbortController()
    if (stopped) controller.abort('shutdown')
    const done = (async () => {
      let out: ScheduleRunOutcome
      try {
        out = await withSpan('schedule.run', { 'schedule.id': run.scheduleId, 'run.id': run.runId, trigger: run.trigger }, async (span) => {
          const res = await executeSchedule(run, {
            signal: controller.signal,
            maxRunCostUsd,
            timeoutMs,
            deps: { renewLease: (r: ClaimedScheduleRun) => db.renewScheduleLease(r.ownerEmail, r.runId, instanceId, leaseMs), heartbeatMs },
          })
          span.setAttribute('status', res.status)
          if (res.errorCode) span.setAttribute('error_code', res.errorCode)
          return res
        })
      } catch (e) {
        log.warn('schedule scheduler: a run threw', { schedule_id: run.scheduleId, run_id: run.runId, err: e })
        out = { ...CRASHED, turnRunId: null, dropped: [] }
      }
      try {
        const disable = out.errorCode != null && SCHEDULE_PERMANENT_ERRORS.has(out.errorCode)
        let written = false
        for (let attempt = 1; ; attempt++) {
          try {
            written = await db.finishScheduleRun(run.ownerEmail, run.runId, instanceId, out, { bookkeeping: { scheduleId: run.scheduleId, disable, failureThreshold, trigger: run.trigger } })
            break
          } catch (e) {
            if (attempt >= FINISH_ATTEMPTS) throw e
            log.warn('schedule scheduler: finishing a run failed, retrying', { schedule_id: run.scheduleId, run_id: run.runId, attempt, err: e })
            await new Promise((res) => setTimeout(res, FINISH_RETRY_MS * attempt))
          }
        }
        if (!written) {
          log.warn('schedule scheduler: run finished after losing its lease', { schedule_id: run.scheduleId, run_id: run.runId })
          return
        }
        log.info(`schedule scheduler: run ${out.status}`, { schedule_id: run.scheduleId, run_id: run.runId, status: out.status, error_code: out.errorCode, disabled: disable })
      } catch (e) {
        log.warn('schedule scheduler: could not record a run outcome', { schedule_id: run.scheduleId, run_id: run.runId, err: e })
      }
    })()
    inflight.set(`s:${run.runId}`, { controller, done })
    void done.finally(() => {
      inflight.delete(`s:${run.runId}`)
      if (!stopped) void rearm()
    })
  }

  const offChanged = onAgentsChanged(() => kick())
  function kick(): void {
    if (stopped) return
    void rearm()
  }
  // a request (the auth middleware's touchMaintenance): refresh the due time at most once per window, so a schedule created on another replica is found while the
  // app is used. Synchronous and free when the window has not passed; nothing runs on an idle app.
  const offTouch = refreshMs > 0 ? onMaintenanceTouch(() => touch()) : () => {}
  function touch(): void {
    if (stopped || ticking || bootPending) return
    const t = now()
    if (t - lastRefreshAt < refreshMs) return
    lastRefreshAt = t
    void rearm()
  }

  arm(firstDelayMs)

  return {
    kick,
    async stop() {
      if (stopped) return
      stopped = true
      generation++
      disarm()
      offChanged()
      offTouch()
      for (const r of inflight.values()) r.controller.abort('shutdown')
      // in-flight runs and a claim that was mid-flight (its runs start already aborted) settle within one bound
      const deadline = Date.now() + stopTimeoutMs
      for (let pass = 0; pass < 2; pass++) {
        const pending = [ticking, ...[...inflight.values()].map((r) => r.done)].filter((p): p is Promise<void> => p != null)
        if (!pending.length) break
        let bound: ReturnType<typeof setTimeout> | undefined
        const timedOut = new Promise<'timeout'>((res) => (bound = setTimeout(() => res('timeout'), Math.max(0, deadline - Date.now()))))
        const r = await Promise.race([Promise.allSettled(pending).then(() => 'settled' as const), timedOut])
        if (bound) clearTimeout(bound)
        if (r === 'timeout') break
      }
    },
  }
}
