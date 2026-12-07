// Lazy maintenance (D52, v2-scope runner-t2): the hourly sweeps no longer run on a timer.
//
// Why: a timer that queries Lakebase every hour keeps the database awake for an app nobody opened (scale to zero is the point of the
// platform). The cleanup is only ever needed while somebody USES the app, and everything it removes is already invisible without it:
// an expired share is refused at read time (shares.ts loadShare/readable), a run whose lease lapsed is recovered by the next turn on its chat,
// the sessions past the retention window are an admin policy of days. So the first authenticated request after an hour starts a round in the
// background, after the request has been let through (never in its path), and with no request there is no database call at all.
//
// Two layers, both cheap:
//   - createLazyMaintenance().touch() is the in-process gate: synchronous, no I/O, one round at a time, at most one attempt an hour per
//     process. Two concurrent requests start one round.
//   - runMaintenance() is the cross-replica claim: in one maintenance-identity transaction it takes the try-variant advisory lock
//     (MAINTENANCE_LOCK_KEY) and compares the stored stamp (app_settings.maintenance_last_sweep_at); only the replica that moves the stamp runs
//     the sweeps. The sweeps keep their own locks (and the retention its daily stamp), so a crash or a second trigger can never double work.
import { runRetentionSweep, runEphemeralSweep, runShareSweep, runTurnSweep, claimMaintenanceRound } from './retention.ts'
import { logger } from './log.ts'
export { MAINTENANCE_STAMP_KEY } from './retention.ts'

export const MAINTENANCE_INTERVAL_MS = 60 * 60 * 1000

type Logger = { info(msg: string, fields?: Record<string, unknown>): unknown; warn(msg: string, fields?: Record<string, unknown>): unknown }

/** The sweeps of one round, each independent: one failing never stops the others. */
export const DEFAULT_SWEEPS: ReadonlyArray<() => Promise<unknown>> = Object.freeze([() => runRetentionSweep(), () => runEphemeralSweep(), () => runShareSweep(), () => runTurnSweep()])

export type MaintenanceResult = { status: 'done'; failed: number } | { status: 'skipped'; reason: 'locked' | 'recent' }

/**
 * One round, if this replica wins the claim. `now` and `sweeps` are for tests. Resolves { status: 'done', failed } (the number of sweeps that threw,
 * each logged) or { status: 'skipped', reason }.
 */
export async function runMaintenance({
  now = Date.now,
  intervalMs = MAINTENANCE_INTERVAL_MS,
  sweeps = DEFAULT_SWEEPS,
  log = logger,
}: { now?: () => number; intervalMs?: number; sweeps?: ReadonlyArray<() => Promise<unknown>>; log?: Logger } = {}): Promise<MaintenanceResult> {
  const started = now()
  const claim = await claimMaintenanceRound({ started, intervalMs })
  if (claim !== 'claimed') return { status: 'skipped', reason: claim }
  const settled = await Promise.allSettled(sweeps.map((s) => s()))
  let failed = 0
  for (const r of settled) {
    if (r.status === 'rejected') {
      failed++
      log.warn('maintenance sweep failed', { err: r.reason })
    }
  }
  return { status: 'done', failed }
}

/**
 * The in-process gate. touch() is called by every authenticated request: it never waits, never throws, does no I/O and starts at most one round per
 * `intervalMs` (the attempt is stamped before the round, so two concurrent requests start one, and a failing database is not hammered).
 * The round starts after the current request has moved on (setImmediate), so it can never sit in a response's path.
 */
export function createLazyMaintenance({
  run = () => runMaintenance(),
  now = () => Date.now(),
  intervalMs = MAINTENANCE_INTERVAL_MS,
  log = logger,
}: { run?: () => Promise<unknown>; now?: () => number; intervalMs?: number; log?: Logger } = {}): { touch(): void } {
  let lastAttempt: number | null = null
  let running = false
  return {
    touch(): void {
      if (running) return
      const t = now()
      if (lastAttempt !== null && t - lastAttempt < intervalMs) return
      lastAttempt = t
      running = true
      setImmediate(() => {
        Promise.resolve()
          .then(run)
          .catch((e) => log.warn('maintenance round failed', { err: e }))
          .finally(() => {
            running = false
          })
      })
    },
  }
}

// the suites that import the app drive the sweeps directly: under node --test a request starts no round of its own (a test installs a gate with setMaintenanceForTest)
let current: { touch(): void } = process.env.NODE_TEST_CONTEXT ? { touch() {} } : createLazyMaintenance()
const killed = () => String(process.env.RETENTION_SWEEP || '').toLowerCase() === 'off'

// Other lazy work that wants "a request just happened" and nothing else (the scheduler's refresh of its due time, v2-scope runner-t4 / D52). Each hook must be
// synchronous, cheap and gate itself; the kill switch below is the sweeps' and does not stop them.
const touchHooks = new Set<() => void>()

/** Subscribes `fn` to every accepted request; returns the unsubscribe. A hook that throws never costs the request or the other hooks. */
export function onMaintenanceTouch(fn: () => void): () => void {
  touchHooks.add(fn)
  return () => void touchHooks.delete(fn)
}

/** Called by the auth middleware once an identity was accepted. RETENTION_SWEEP=off (the kill switch) never starts a round. */
export function touchMaintenance(): void {
  if (!killed()) current.touch()
  for (const hook of [...touchHooks]) {
    try {
      hook()
    } catch {
      // a hook's failure is its own
    }
  }
}

/** Tests: replaces the process-wide gate (returns the previous one). */
export function setMaintenanceForTest(next: { touch(): void }): { touch(): void } {
  const prev = current
  current = next
  return prev
}
