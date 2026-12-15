// The dispatcher and the watchdog of scheduled tasks (sched-t3, design-schedules-jobs.md 5.2, 5.4, 6.1, 6.3, 14.1, 14.4 item 3).
//
// At a claimed due slot the app, AS ITS SERVICE PRINCIPAL (which holds CAN_MANAGE_RUN on the owner's bridge job and nothing more), calls Jobs `run-now` with
//   { job_id, idempotency_token: dispatchId, job_parameters: { dispatch_id: dispatchId } }     (exactly that, no other parameter, ever)
// The bridge then calls POST /api/schedules/fire as the user, which runs the turns as the user (routes/schedules.ts). This module is the ONLY place the
// SP token is used for scheduled tasks, and it can only start a run: there is no write verb here (no create, edit or delete of a job).
//
// A Jobs error becomes a DispatchCode. Permanent ones (the owner is gone, the bridge is gone, the SP lost its permission) fail the dispatch AND pause every
// schedule of the owner in one transaction (6.3); transient ones are retried with the SAME idempotency token (at most one job run per dispatch), then fail the
// runs without pausing anything.
//
// The watchdog: dispatch + 30 min. If no fire arrived the runs fail as bridge_run_failed (the Jobs run is read only to refine the code). It keys on "no fire
// arrived", NEVER on the Jobs run state: a serverless script run can end FAILED after a good fire (14.4 item 3). It touches the database only when it fires
// the timer, and the one write is guarded (a dispatch that fired, even on another replica, is not touched).
import { appServiceToken } from '../db.ts'
import { workspaceHost } from '../authz.ts'
import { logger } from '../log.ts'
import { schedulesDegraded } from './degraded.ts'
import type { DegradedTracker } from './degraded.ts'
import type { ClaimedDispatch } from '../db/agentScheduler.ts'

export type DispatchCode =
  | 'bridge_missing'
  | 'bridge_unverified'
  | 'owner_inactive'
  | 'sp_permission_missing'
  | 'sp_permission_denied'
  | 'jobs_unavailable'
  | 'rate_limited'
  | 'bridge_run_failed'

/** The watchdog waits this long after the dispatch before it decides no fire is coming (the fire route accepts the same window). */
export const WATCHDOG_MS = 30 * 60_000

/**
 * Jobs `run-now` error -> code. Table-tested on the recorded texts of probes P4 (a non-admin SP setting run_as), P6 (CAN_MANAGE_RUN cannot edit) and P10
 * (a deactivated principal at trigger time). `status` 0 = the call itself failed. Order matters: the most specific text first.
 */
export function classifyJobsError(status: number, text: string): { code: DispatchCode; transient: boolean } {
  const t = String(text || '')
  if (/not an active member/i.test(t) || /Delegating principal/i.test(t)) return { code: 'owner_inactive', transient: false }
  if (status === 404 || /RESOURCE_DOES_NOT_EXIST/.test(t) || /job \d+ does not exist/i.test(t)) return { code: 'bridge_missing', transient: false }
  if (status === 403) {
    if (/run_as/i.test(t) || /themselves only/i.test(t)) return { code: 'sp_permission_denied', transient: false }
    if (/Admin or Owner permissions/i.test(t) || /CAN_MANAGE_RUN/.test(t) || /PERMISSION_DENIED/.test(t)) return { code: 'sp_permission_missing', transient: false }
    return { code: 'sp_permission_denied', transient: false }
  }
  if (status === 429 || /maximum number of concurrent|quota|rate limit/i.test(t)) return { code: 'rate_limited', transient: true }
  return { code: 'jobs_unavailable', transient: true }
}

/** The run-now body. The idempotency token IS the dispatch id: a retry of the same dispatch can never start a second job run. */
export function runNowBody(jobId: number, dispatchId: string) {
  return { job_id: jobId, idempotency_token: dispatchId, job_parameters: { dispatch_id: dispatchId } }
}

export interface JobRunState {
  life_cycle_state?: string
  result_state?: string
  state_message?: string
}
export interface SpRunner {
  /** status is the HTTP status (0 when the call itself failed); runId only on 200 */
  runNow(jobId: number, dispatchId: string): Promise<{ status: number; text: string; runId?: number }>
  /** the Jobs run, read only by the watchdog, after a fire that never arrived */
  getRun(runId: number): Promise<{ status: number; state?: JobRunState }>
}
export interface SpRunnerDeps {
  token?: () => Promise<string | null>
  host?: () => string
  fetchImpl?: typeof fetch
  timeoutMs?: number
}
export function createSpRunner(deps: SpRunnerDeps = {}): SpRunner {
  const token = deps.token ?? appServiceToken
  const host = deps.host ?? workspaceHost
  const doFetch = deps.fetchImpl ?? fetch
  const timeout = () => AbortSignal.timeout(deps.timeoutMs ?? 15_000)
  return {
    async runNow(jobId, dispatchId) {
      if (!Number.isSafeInteger(jobId) || jobId <= 0) return { status: 400, text: 'bad_job_id' }
      try {
        const t = await token()
        if (!t) return { status: 0, text: 'no_token' }
        const r = await doFetch(`${host()}/api/2.2/jobs/run-now`, {
          method: 'POST',
          headers: { authorization: `Bearer ${t}`, 'content-type': 'application/json' },
          body: JSON.stringify(runNowBody(jobId, dispatchId)),
          signal: timeout(),
        })
        if (r.status !== 200) return { status: r.status, text: (await r.text().catch(() => '')).slice(0, 2000) }
        const j = (await r.json().catch(() => ({}))) as { run_id?: unknown }
        return { status: 200, text: '', ...(Number.isSafeInteger(j.run_id) ? { runId: j.run_id as number } : {}) }
      } catch {
        return { status: 0, text: '' }
      }
    },
    async getRun(runId) {
      if (!Number.isSafeInteger(runId) || runId <= 0) return { status: 400 }
      try {
        const t = await token()
        if (!t) return { status: 0 }
        const r = await doFetch(`${host()}/api/2.2/jobs/runs/get?run_id=${runId}`, { headers: { authorization: `Bearer ${t}` }, signal: timeout() })
        if (r.status !== 200) return { status: r.status }
        const j = (await r.json()) as { state?: JobRunState }
        return { status: 200, ...(j.state ? { state: j.state } : {}) }
      } catch {
        return { status: 0 }
      }
    },
  }
}
let sharedRunner: SpRunner | null = null
export const defaultSpRunner = (): SpRunner => (sharedRunner ??= createSpRunner())

type Logger = { info(msg: string, f?: Record<string, unknown>): unknown; warn(msg: string, f?: Record<string, unknown>): unknown }

/** The database calls of the dispatcher (the scheduler identity; server/db/agentScheduler.ts). */
export interface DispatchDb {
  /** claimed -> dispatched (the dispatch and its runs); false when it is not claimed any more */
  markDispatching(d: ClaimedDispatch): Promise<boolean>
  recordJobRun(dispatchId: string, ownerEmail: string, jobRunId: number): Promise<void>
  /** the dispatch and its runs fail with `code`; pauseOwner also pauses every active schedule of the owner, in the same transaction */
  failDispatch(dispatchId: string, ownerEmail: string, code: DispatchCode, o: { pauseOwner: boolean }): Promise<unknown>
}
export interface Watchdog {
  arm(dispatchId: string, ownerEmail: string, jobRunId: number | null): void
  /** the fire arrived: no timer, no database call */
  fired(dispatchId: string): void
  stop(): void
}

export interface DispatcherOptions {
  runner: SpRunner
  db: DispatchDb
  watchdog?: Pick<Watchdog, 'arm'> & Partial<Watchdog>
  sleep?: (ms: number) => Promise<void>
  /** waits between the attempts after a transient failure (so 1 + backoff.length attempts) */
  backoffMs?: number[]
  log?: Logger
}

export function createDispatcher(o: DispatcherOptions): { onDispatch(d: ClaimedDispatch): Promise<void> } {
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const backoff = o.backoffMs ?? [5_000, 30_000]
  const log = o.log ?? logger
  return {
    async onDispatch(d) {
      // no bridge, or one the app does not trust: nothing is called, and the owner's schedules wait for a new activation
      if (d.bridgeJobId == null || d.bridgeState == null) return void (await o.db.failDispatch(d.dispatchId, d.ownerEmail, 'bridge_missing', { pauseOwner: true }))
      if (d.bridgeState !== 'active') return void (await o.db.failDispatch(d.dispatchId, d.ownerEmail, 'bridge_unverified', { pauseOwner: true }))
      // marked BEFORE run-now: the bridge's fire (about 2 min later) must find the dispatch dispatched, never claimed
      if (!(await o.db.markDispatching(d))) return
      let last: { code: DispatchCode; transient: boolean } = { code: 'jobs_unavailable', transient: true }
      for (let attempt = 0; attempt <= backoff.length; attempt++) {
        if (attempt > 0) await sleep(backoff[attempt - 1]!)
        const r = await o.runner.runNow(d.bridgeJobId, d.dispatchId)
        if (r.status === 200) {
          if (r.runId != null) await o.db.recordJobRun(d.dispatchId, d.ownerEmail, r.runId).catch((e) => log.warn('schedule dispatch: could not record the job run id', { dispatch_id: d.dispatchId, err: e }))
          o.watchdog?.arm(d.dispatchId, d.ownerEmail, r.runId ?? null)
          return
        }
        last = classifyJobsError(r.status, r.text)
        if (!last.transient) break
        log.warn('schedule dispatch: run-now failed, will retry', { dispatch_id: d.dispatchId, code: last.code, attempt: attempt + 1 })
      }
      await o.db.failDispatch(d.dispatchId, d.ownerEmail, last.code, { pauseOwner: !last.transient })
    },
  }
}

export interface WatchdogOptions {
  runner: Pick<SpRunner, 'getRun'>
  db: {
    /** one guarded write: false when the dispatch is no longer waiting for a fire (it fired, or was already failed) */
    failUnfired(dispatchId: string, ownerEmail: string, code: DispatchCode): Promise<boolean>
  }
  setTimer?: (fn: () => unknown, ms: number) => unknown
  clearTimer?: (h: unknown) => void
  ms?: number
  degraded?: DegradedTracker
  log?: Logger
}

/** The code of a dispatch whose fire never arrived: the Jobs run only refines it, it never decides whether to fail. */
function codeFromRun(state?: JobRunState): DispatchCode {
  const m = state?.state_message ?? ''
  if (/not an active member/i.test(m)) return 'owner_inactive'
  if (/too many requests|rate limit|quota/i.test(m)) return 'rate_limited'
  return 'bridge_run_failed'
}

export function createWatchdog(o: WatchdogOptions): Watchdog {
  const setTimer = o.setTimer ?? ((fn: () => unknown, ms: number) => setTimeout(fn, ms))
  const clearTimer = o.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>))
  const ms = o.ms ?? WATCHDOG_MS
  const degraded = o.degraded ?? schedulesDegraded
  const log = o.log ?? logger
  const timers = new Map<string, unknown>()
  // A fire this process saw, kept even when no timer is armed yet (the fire can beat the dispatcher's arm after run-now) or while an expiry is already in
  // flight (during the Jobs lookup). Bounded: a marker is dropped after the watchdog window plus a minute, by which time no fire is accepted (410).
  const marks = new Map<string, unknown>()
  async function expire(dispatchId: string, ownerEmail: string, jobRunId: number | null) {
    timers.delete(dispatchId)
    if (marks.has(dispatchId)) return
    try {
      let code: DispatchCode = 'bridge_run_failed'
      if (jobRunId != null) {
        const r = await o.runner.getRun(jobRunId)
        if (r.status === 200) code = codeFromRun(r.state)
      }
      // a fire may have landed while the Jobs run was being read: re-check right before the one database call
      if (marks.has(dispatchId)) return
      // A fire taken by ANOTHER replica is invisible here (no shared state, and the watchdog is an allowed read, D52): this is then exactly ONE guarded
      // update per dispatch, which changes no row when a fire was recorded (status is no longer `dispatched`).
      const wrote = await o.db.failUnfired(dispatchId, ownerEmail, code)
      if (!wrote) return // it fired (here or on another replica) after all: nothing to count
      if (code === 'bridge_run_failed') degraded.recordFailure()
      log.warn('schedule watchdog: no fire arrived', { dispatch_id: dispatchId, code })
    } catch (e) {
      log.warn('schedule watchdog: could not fail an unfired dispatch', { dispatch_id: dispatchId, err: e })
    }
  }
  return {
    arm(dispatchId, ownerEmail, jobRunId) {
      if (marks.has(dispatchId)) return // the fire already arrived: nothing to wait for
      const h = setTimer(() => expire(dispatchId, ownerEmail, jobRunId), ms)
      ;(h as { unref?: () => unknown } | null)?.unref?.()
      timers.set(dispatchId, h)
    },
    fired(dispatchId) {
      const h = timers.get(dispatchId)
      if (h !== undefined) {
        clearTimer(h)
        timers.delete(dispatchId)
      }
      if (marks.has(dispatchId)) return
      const m = setTimer(() => void marks.delete(dispatchId), ms + 60_000)
      ;(m as { unref?: () => unknown } | null)?.unref?.()
      marks.set(dispatchId, m)
    },
    stop() {
      for (const h of timers.values()) clearTimer(h)
      for (const h of marks.values()) clearTimer(h)
      timers.clear()
      marks.clear()
    },
  }
}
