// The scheduled-task engine (sched-t1, design-schedules-jobs.md §14.1; ADR-0018's timer rules, minus its 15-minute database poll).
//
// The database is read only at BOOT (the one read with no user present: a restart on a quiet weekend must still see Monday 08:00), at a DUE SLOT (the claim,
// then one finish per run), when a failed read left the cache dirty, and opportunistically at most once per 5 minutes on a user request (touch(): the
// database is awake for that request anyway). Between those the engine is memory: the next-due slot and the admin's envelope switch live in a cache, the
// timer chain re-arms itself every 15 minutes at most (a pure in-memory wake: it catches a drifted clock, never reads) and never asks setTimeout for more
// than 2^31-1 ms (24.8 days; Node turns a longer delay into 1 ms), so a monthly slot costs no extra read and still fires on time.
//
// The claim is the single source of truth (server/db/agentScheduler.ts claimScheduleDispatches): another replica's edit, a stale cache or a late signal can
// make a wake early or empty (one extra claim, which also returns the real next slot), never lose a slot and never run one twice.
//
// What a claimed dispatch DOES (the grant's in-process fire, server/domains/schedules/grantDispatch.ts) is behind `onDispatch`, the seam.
import { claimScheduleDispatches, finishScheduleRun, loadScheduleState, skipClaimedDispatches } from '../../db/agentScheduler.ts'
import type { ClaimedDispatch, ScheduleClaimOptions, ScheduleClaimResult, ScheduleRunOutcome } from '../../db/agentScheduler.ts'
import { nextSlot } from '../../db/schedules.ts'
import { onSchedulesChanged } from './scheduleEvents.ts'
import { setEnvelopeProvider } from './envelope.ts'
import type { ScheduleSignal } from './scheduleEvents.ts'
import { withSpan } from '../../telemetry.ts'
import { logger, runWithRequestContext } from '../../log.ts'

export type { ClaimedDispatch, ClaimedScheduleRun, ScheduleClaimResult, ScheduleRunOutcome } from '../../db/agentScheduler.ts'
type Logger = { info(msg: string, fields?: Record<string, unknown>): unknown; warn(msg: string, fields?: Record<string, unknown>): unknown }

/** Every database call the engine makes, so a test can count or replace them. */
export interface ScheduleDb {
  /** the boot read (and the refresh): the earliest active slot and the envelope switch, ONE call */
  loadState: () => Promise<{ enabled: boolean; nextDueAt: Date | null }>
  claim: (o: ScheduleClaimOptions) => Promise<ScheduleClaimResult>
  finishRun: (ownerEmail: string, runId: string, out: ScheduleRunOutcome, o?: { failureThreshold?: number; pauseReason?: string | null }) => Promise<boolean>
  /** releases claimed dispatches that will not be sent (the envelope went off while the claim was in flight): the runs become skipped, nothing is counted as a failure */
  skipDispatches?: (dispatchIds: string[]) => Promise<number>
}

export interface ScheduleEngineOptions {
  env?: Record<string, string | undefined>
  instanceId?: string
  now?: () => number
  setTimer?: (fn: () => unknown, ms: number) => unknown
  clearTimer?: (h: unknown) => void
  maxSleepMs?: number
  limit?: number
  graceMs?: number
  staleMs?: number
  failureThreshold?: number
  stopTimeoutMs?: number
  log?: Logger
  /** what to do with a claimed dispatch (the owner's grant fires it in process). Errors are logged; the claim's stale watchdog fails what never fires. */
  onDispatch: (d: ClaimedDispatch) => unknown
  /** false = claim nothing this tick (memory only; re-checked every minute). The offline grant's "integration not configured" (sched-g-t4, §15.8). */
  claimGate?: () => boolean
  /**
   * The offline grant's keep-alive (§15.15.4): `owners` lists whom to ask (owners with an enabled schedule), `run(owner)` mints once for a grant not refreshed for
   * 7 days and discards the token (a grant that is not stale costs one read, no mint). It NEVER wakes the database: one page per pass, at most hourly, right
   * after a read or a claim that happened anyway (boot, a due slot, a user's touch). `owners(after)` returns up to `pageSize` owners after the cursor (null =
   * from the start); a short page wraps. An owner is asked again only after 24 h. Failures are logged by code and never reach the claim.
   */
  keepAlive?: { owners: (after: string | null) => Promise<string[]>; run: (ownerEmail: string) => Promise<unknown>; pageSize?: number }
  /** the token key ring's rotation check (§15.15.4), piggybacked like the keep-alive: at most hourly, after a database wake that happened anyway; never a timer of its own */
  rotation?: { tick: () => Promise<unknown> }
  db?: Partial<ScheduleDb>
}
export interface ScheduleEngine {
  /** what this process just learned (a write of its own): merged into the cache with NO read */
  signal(s: ScheduleSignal): void
  /** a user request passed: refresh the cache from the database if the last refresh is older than 5 minutes */
  touch(): Promise<void>
  /** a run's outcome, as its owner (retried a few times; false = not the owner's, or already terminal) */
  finish(ownerEmail: string, runId: string, out: ScheduleRunOutcome, o?: { pauseReason?: string | null }): Promise<boolean>
  stop(): Promise<void>
}

export const SCHEDULE_ENGINE_DEFAULTS = Object.freeze({
  maxSleepMs: 15 * 60_000,
  limit: 50,
  graceMs: 60 * 60_000,
  staleMs: 30 * 60_000,
  failureThreshold: 3,
  stopTimeoutMs: 10_000,
})
/** setTimeout's ceiling is 2^31-1 ms; stay one second under it */
const MAX_TIMER_MS = 2 ** 31 - 1 - 1000
/** a due slot fires after this much, never in a hot loop (also what an early DB clock costs: one empty claim per this) */
const MIN_REARM_MS = 500
/** after a failed read or claim: look again soon */
const RETRY_MS = 60_000
/** another replica holds the claim: it is taking this slot, look again shortly */
const LOCKED_RETRY_MS = 5_000
/** the opportunistic refresh on a user request */
const TOUCH_EVERY_MS = 5 * 60_000
/** the maintenance (keep-alive page, key-rotation check): at most this often, and only right after a database wake that happened anyway */
const MAINTENANCE_EVERY_MS = 60 * 60_000
/** a rotation deferred (schema behind) is retried at touch cadence this many times, then hourly */
const ROTATION_DEFERRAL_RETRIES = 12
/** an owner whose grant was just checked is not asked again for this long */
const KEEP_ALIVE_REASK_MS = 24 * 60 * 60_000
const KEEP_ALIVE_PAGE = 500
const FINISH_ATTEMPTS = 3
const FINISH_RETRY_MS = 50

/** null unless env.SCHEDULES_ENABLED === '1' (no timer, no SQL). */
export function startScheduleEngine(o: ScheduleEngineOptions): ScheduleEngine | null {
  const env = o.env ?? process.env
  if (env.SCHEDULES_ENABLED !== '1') return null
  const D = SCHEDULE_ENGINE_DEFAULTS
  const now = o.now ?? (() => Date.now())
  const setTimer = o.setTimer ?? ((fn: () => unknown, ms: number) => setTimeout(fn, ms))
  const clearTimer = o.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>))
  const log = o.log ?? logger
  const maxSleepMs = Math.min(o.maxSleepMs ?? D.maxSleepMs, 24 * 3600_000 * 60)
  const limit = o.limit ?? D.limit
  const graceMs = o.graceMs ?? D.graceMs
  const staleMs = o.staleMs ?? D.staleMs
  const failureThreshold = o.failureThreshold ?? D.failureThreshold
  const stopTimeoutMs = o.stopTimeoutMs ?? D.stopTimeoutMs
  const instanceId = o.instanceId ?? `${process.pid}-${Math.random().toString(36).slice(2, 10)}`
  const db: ScheduleDb = { loadState: loadScheduleState, claim: claimScheduleDispatches, finishRun: finishScheduleRun, skipDispatches: skipClaimedDispatches, ...o.db }

  // the next-due cache: what the engine believes without asking the database
  const cache = { enabled: false, nextDueAt: null as number | null, dirty: false }
  let lastRefresh = Number.NEGATIVE_INFINITY
  let stopped = false
  let handle: unknown = null
  let ticking: Promise<void> | null = null
  let reloading: Promise<void> | null = null
  // what signals told us while a read or a claim was in flight: applied on top of its (older) answer
  let during: { at: number | null; enabled: boolean | undefined } = { at: null, enabled: undefined }
  const inflight = new Set<Promise<unknown>>()
  let lastKeepAlive = Number.NEGATIVE_INFINITY
  let lastRotation = Number.NEGATIVE_INFINITY
  let keeping = false
  let rotating = false
  let rotationDeferrals = 0
  let cursor: string | null = null
  const askedAt = new Map<string, number>()

  // The maintenance (the keep-alive and the key-rotation check) NEVER wakes the database on its own (D52): it runs only right after a read or a claim that
  // happened anyway (boot, a due slot, a user's touch), each at most hourly. An engine with nothing due makes no database call, however long it idles.
  // The admin's envelope is a FULL kill switch: with it OFF no user's token is presented for any reason, so the keep-alive (which mints with refresh tokens) does not even
  // list whom to ask. The key rotation uses no user token and continues. Turning the envelope back on resumes the keep-alive at the next database wake that already
  // happens (the throttle is not consumed while off), never from a new timer.
  function maybeMaintain(): void {
    if (stopped || (o.claimGate && !o.claimGate())) return
    if (cache.enabled) maybeKeepAlive()
    maybeRotate()
  }

  function maybeRotate(): void {
    const rot = o.rotation
    if (!rot || rotating || now() - lastRotation < MAINTENANCE_EVERY_MS) return
    rotating = true
    lastRotation = now() // set first: a failure is retried at the next wake after an hour, never in a loop
    const p = (async () => {
      try {
        const out = (await rot.tick()) as { deferred?: unknown } | null | undefined
        if (out && out.deferred) {
          // the schema is not current yet (the first request applies the migrations): the hour is NOT spent, the next touch retries; bounded, then hourly again
          if (rotationDeferrals < ROTATION_DEFERRAL_RETRIES) {
            rotationDeferrals++
            lastRotation = Number.NEGATIVE_INFINITY
          }
        } else rotationDeferrals = 0
      } catch {
        log.warn('schedule engine: the key rotation check failed', { code: 'key_rotation_failed' }) // never the message
      } finally {
        rotating = false
      }
    })()
    inflight.add(p)
    void p.finally(() => inflight.delete(p))
  }

  function maybeKeepAlive(): void {
    const ka = o.keepAlive
    if (!ka || keeping || now() - lastKeepAlive < MAINTENANCE_EVERY_MS) return
    keeping = true
    lastKeepAlive = now()
    const p = (async () => {
      try {
        // ONE bounded page per pass, from a cursor after the last owner asked; a short page wraps to the start, so every owner is visited in turn
        const size = ka.pageSize ?? KEEP_ALIVE_PAGE
        const owners = await ka.owners(cursor)
        cursor = owners.length >= size ? owners[owners.length - 1]! : null
        for (const owner of owners) {
          if (stopped || !cache.enabled) return // switched off mid-page: not one more owner
          if (now() - (askedAt.get(owner) ?? Number.NEGATIVE_INFINITY) < KEEP_ALIVE_REASK_MS) continue
          askedAt.set(owner, now())
          try {
            await ka.run(owner)
          } catch {
            log.warn('schedule engine: a keep-alive failed', { code: 'keep_alive_failed' }) // never the message
          }
        }
        for (const [k, t] of askedAt) if (now() - t >= KEEP_ALIVE_REASK_MS) askedAt.delete(k)
      } catch {
        log.warn('schedule engine: could not list the keep-alive owners', { code: 'keep_alive_list_failed' })
      } finally {
        keeping = false
      }
    })()
    inflight.add(p)
    void p.finally(() => inflight.delete(p))
  }

  const disarm = () => {
    if (handle !== null) clearTimer(handle)
    handle = null
  }
  // Arms ONE timer: for the next-due slot (capped at the max sleep and at setTimeout's ceiling, so a long wait is a chain of memory-only wakes)
  const arm = (forceMs?: number) => {
    disarm()
    if (stopped) return
    let ms: number
    if (forceMs !== undefined) ms = forceMs
    else if (cache.enabled && cache.nextDueAt !== null) ms = Math.max(MIN_REARM_MS, cache.nextDueAt - now())
    else ms = maxSleepMs
    ms = Math.max(0, Math.min(ms, maxSleepMs, MAX_TIMER_MS))
    const h = setTimer(() => void wake(), Math.round(ms))
    ;(h as { unref?: () => unknown } | null)?.unref?.()
    handle = h
  }

  const merge = (at: Date | null): number | null => {
    let t = at ? at.getTime() : null
    if (during.at !== null && (t === null || during.at < t)) t = during.at
    return t
  }
  // The engine's work runs in a context of its OWN (sched-obs): a timer, a boot read or a touch keeps the AsyncLocalStorage of whoever armed or started it, so every
  // later tick logged the request_id of the proposals/accept request that happened to start the engine. Each read and each tick gets a fresh run id instead.
  let runSeq = 0
  const detached = <T>(fn: () => T): T => runWithRequestContext({ requestId: `sched-engine-${instanceId}-${++runSeq}` }, fn)
  const beginBusy = () => {
    during = { at: null, enabled: undefined }
  }

  async function wake(): Promise<void> {
    handle = null
    if (stopped) return
    if (cache.dirty) return reload()
    if (cache.enabled && cache.nextDueAt !== null && now() >= cache.nextDueAt) return tick()
    arm() // nothing due: a pure in-memory re-arm (the maintenance is NOT run here: no database wake of its own)
  }

  // the boot read, a refresh after a failure, and touch(): one call
  function reload(): Promise<void> {
    if (stopped) return Promise.resolve()
    if (reloading) return reloading
    beginBusy()
    reloading = detached(async () => {
      let retry: number | undefined
      let fresh = false
      try {
        const r = await db.loadState()
        if (stopped) return
        cache.enabled = during.enabled ?? r.enabled
        cache.nextDueAt = merge(r.nextDueAt)
        cache.dirty = false
        fresh = true
        lastRefresh = now()
      } catch (e) {
        log.warn('schedule engine: could not read the next slot', { err: e })
        cache.dirty = true
        retry = RETRY_MS
      } finally {
        reloading = null
      }
      if (fresh) maybeMaintain()
      arm(retry)
    })
    return reloading
  }

  function tick(): Promise<void> {
    if (stopped) return Promise.resolve()
    if (ticking) return ticking // one claim at a time in this process
    if (o.claimGate && !o.claimGate()) {
      arm(RETRY_MS) // a gate that is closed costs no database call; look again soon
      return Promise.resolve()
    }
    beginBusy()
    ticking = detached(async () => {
      let retry: number | undefined
      let fresh = false // true only when this claim READ the persisted switch (not locked, not failed): only then is the cache verified
      try {
        const r = await withSpan('schedule.claim', {}, async (span) => {
          const res = await db.claim({ instanceId, limit, graceMs, staleMs, next: nextSlot, failureThreshold })
          span.setAttribute('dispatches', res.dispatches.length)
          span.setAttribute('skipped', res.skipped)
          span.setAttribute('locked', res.locked)
          return res
        })
        if (stopped) return
        lastRefresh = now()
        if (r.locked) {
          retry = LOCKED_RETRY_MS
        } else {
          fresh = true
          cache.nextDueAt = merge(r.nextDueAt)
          // the claim read the persisted switch: it is authoritative, so this replica learns an off another one committed. A signal that arrived while the claim
          // was in flight is newer than its answer and wins.
          if (during.enabled !== undefined) cache.enabled = during.enabled
          else if (typeof r.enabled === 'boolean') cache.enabled = r.enabled
          if (r.dispatches.length || r.skipped || r.recovered) log.info(`schedule engine: ${r.dispatches.length} dispatches, ${r.skipped} skipped, ${r.recovered} recovered`, { dispatches: r.dispatches.length, skipped: r.skipped, recovered: r.recovered })
          if (!cache.enabled && r.dispatches.length) {
            // switched off while this claim was in flight: send nothing and release what was claimed (the slot is missed, not back-filled)
            const ids = r.dispatches.map((d) => d.dispatchId)
            log.info(`schedule engine: the envelope is off, releasing ${ids.length} claimed dispatches`, { dispatches: ids.length })
            try {
              await db.skipDispatches?.(ids)
            } catch (e) {
              log.warn('schedule engine: could not release claimed dispatches (the stale watchdog will fail them)', { err: e })
            }
          } else {
            for (const d of r.dispatches) dispatch(d)
          }
        }
      } catch (e) {
        log.warn('schedule engine: claim failed', { err: e })
        cache.dirty = true
        retry = RETRY_MS
      } finally {
        ticking = null
      }
      if (fresh) maybeMaintain() // a locked or failed claim verified nothing: the cache may be stale after another replica's OFF, so no maintenance rides on it
      arm(retry)
    })
    return ticking
  }

  function dispatch(d: ClaimedDispatch) {
    const p = (async () => {
      try {
        await o.onDispatch(d)
      } catch (e) {
        log.warn('schedule engine: a dispatch handler threw', { dispatch_id: d.dispatchId, err: e })
      }
    })()
    inflight.add(p)
    void p.finally(() => inflight.delete(p))
  }

  const off = onSchedulesChanged((s) => signal(s))
  function signal(s: ScheduleSignal): void {
    if (stopped) return
    const busy = ticking !== null || reloading !== null
    if (s.enabled !== undefined) {
      cache.enabled = s.enabled
      if (busy) during.enabled = s.enabled
    }
    if (s.nextDueAt instanceof Date && Number.isFinite(s.nextDueAt.getTime())) {
      const t = s.nextDueAt.getTime()
      if (cache.nextDueAt === null || t < cache.nextDueAt) cache.nextDueAt = t
      if (busy && (during.at === null || t < during.at)) during.at = t
    }
    if (s.dirty) cache.dirty = true
    if (!busy) arm() // a re-arm from memory: no read
  }

  async function touch(): Promise<void> {
    if (stopped || ticking || reloading) return
    if (now() - lastRefresh < TOUCH_EVERY_MS) return
    await reload()
  }

  async function finish(ownerEmail: string, runId: string, out: ScheduleRunOutcome, extra: { pauseReason?: string | null } = {}): Promise<boolean> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await db.finishRun(ownerEmail, runId, out, { failureThreshold, pauseReason: extra.pauseReason })
      } catch (e) {
        if (attempt >= FINISH_ATTEMPTS) throw e
        log.warn('schedule engine: finishing a run failed, retrying', { run_id: runId, attempt, err: e })
        await new Promise((res) => setTimeout(res, FINISH_RETRY_MS * attempt))
      }
    }
  }

  // the admin's switch as this engine believes it (no read): what `schedulesEnvelopeEnabled()` answers
  const me = {}
  setEnvelopeProvider(() => cache.enabled, me)

  // boot: the one read with no user present
  void reload()

  return {
    signal,
    touch,
    finish,
    async stop() {
      if (stopped) return
      stopped = true
      disarm()
      off()
      setEnvelopeProvider(null, me)
      const pending = [ticking, reloading, ...inflight].filter((p): p is Promise<unknown> => p != null)
      if (!pending.length) return
      let bound: ReturnType<typeof setTimeout> | undefined
      const timedOut = new Promise<void>((res) => (bound = setTimeout(res, stopTimeoutMs)))
      await Promise.race([Promise.allSettled(pending), timedOut])
      if (bound) clearTimeout(bound)
    },
  }
}
