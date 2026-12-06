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
import { withTx } from './db/pool.ts'
import { runRetentionSweep, runEphemeralSweep, runShareSweep, runTurnSweep } from './retention.ts'
import { logger } from './log.ts'
import { MAINTENANCE_LOCK_KEY } from './lockKeys.ts'
import { SYSTEM_ACTOR } from './audit.ts'

export const MAINTENANCE_INTERVAL_MS = 60 * 60 * 1000
export const MAINTENANCE_STAMP_KEY = 'maintenance_last_sweep_at'

type Logger = { info(msg: string, fields?: Record<string, unknown>): unknown; warn(msg: string, fields?: Record<string, unknown>): unknown }
interface SweepClient {
  query(sql: string, params?: unknown[]): Promise<{ rows: any[] }>
}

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
  const claim = await withTx('', null, async (c: SweepClient) => {
    await c.query(`SELECT set_config('app.maintenance', 'on', true)`)
    const lock = await c.query(`SELECT pg_try_advisory_xact_lock($1) AS ok`, [MAINTENANCE_LOCK_KEY])
    if (!lock.rows[0].ok) return 'locked' as const
    const stamp = await c.query(`SELECT value #>> '{}' AS at FROM app_settings WHERE key = $1`, [MAINTENANCE_STAMP_KEY])
    const last = stamp.rows[0]?.at ? Date.parse(stamp.rows[0].at) : NaN
    if (Number.isFinite(last) && started - last < intervalMs) return 'recent' as const
    await c.query(
      `INSERT INTO app_settings (key, value, updated_by_hash, updated_at) VALUES ($1, to_jsonb($2::text), $3, NOW())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by_hash = EXCLUDED.updated_by_hash, updated_at = NOW()`,
      [MAINTENANCE_STAMP_KEY, new Date(started).toISOString(), SYSTEM_ACTOR]
    )
    return 'claimed' as const
  })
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

/** Called by the auth middleware once an identity was accepted. RETENTION_SWEEP=off (the kill switch) never starts a round. */
export function touchMaintenance(): void {
  if (!killed()) current.touch()
}

/** Tests: replaces the process-wide gate (returns the previous one). */
export function setMaintenanceForTest(next: { touch(): void }): { touch(): void } {
  const prev = current
  current = next
  return prev
}
