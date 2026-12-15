// "Agendamentos instáveis": the workspace-wide degraded flag (design-schedules-jobs.md 7.1, D60; the T4 hand-off in 14.4).
// 3 or more CONSECUTIVE bridge_run_failed within 24 h. Held in MEMORY: it is updated at the moments the scheduler already writes (the watchdog failing a
// dispatch, a fire arriving) and read by GET /api/schedules/bridge, so it costs no database read of its own (D52). It is per process: after a restart, or on
// another replica, the streak starts again. That errs toward "not degraded", the harmless side.
export interface DegradedOptions {
  now?: () => number
  threshold?: number
  windowMs?: number
}
export interface DegradedTracker {
  /** the watchdog failed a dispatch that never fired (bridge_run_failed) */
  recordFailure(): void
  /** a fire arrived: the bridge works, the streak is over */
  recordSuccess(): void
  isDegraded(): boolean
  /** failures held (tests): never more than the threshold needs */
  size(): number
}

export function createDegradedTracker(o: DegradedOptions = {}): DegradedTracker {
  const now = o.now ?? (() => Date.now())
  const threshold = o.threshold ?? 3
  const windowMs = o.windowMs ?? 24 * 3600_000
  let failures: number[] = [] // the newest `threshold` failures of the current streak
  return {
    recordFailure() {
      failures.push(now())
      if (failures.length > threshold) failures = failures.slice(-threshold)
    },
    recordSuccess() {
      failures = []
    },
    isDegraded() {
      if (failures.length < threshold) return false
      return now() - failures[failures.length - threshold]! <= windowMs
    },
    size: () => failures.length,
  }
}

const shared = createDegradedTracker()
export const schedulesDegraded: DegradedTracker = shared
/** What GET /api/schedules/bridge reports as `degraded` (T4 wires it at merge). */
export const isSchedulesDegraded = (): boolean => shared.isDegraded()
