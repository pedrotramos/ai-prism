// In-process signal between the schedule writes and the schedule engine (sched-t1, design-schedules-jobs.md §14.1).
// A write that can move the earliest due slot (a schedule created, the envelope switched) tells THIS process's engine what it already knows, so the engine
// updates its next-due cache without reading the database. Only this process hears it: another replica finds the change at its next claim or at its
// opportunistic refresh, so a slot is late at worst, never lost and never run twice (the claim is the single source of truth).
export interface ScheduleSignal {
  /** a slot that exists now: the cache keeps the earlier of it and what it holds */
  nextDueAt?: Date | null
  /** the admin's envelope switch */
  enabled?: boolean
  /** the cache can no longer be trusted: read once at the next wake */
  dirty?: boolean
}
type Listener = (s: ScheduleSignal) => void

const listeners = new Set<Listener>()

/** Subscribes `fn`; the returned function unsubscribes it. */
export function onSchedulesChanged(fn: Listener): () => void {
  listeners.add(fn)
  return () => {
    listeners.delete(fn)
  }
}

/** Calls every listener once, synchronously. A listener that throws never stops the others or the caller. */
export function notifySchedulesChanged(s: ScheduleSignal = {}): void {
  for (const fn of [...listeners]) {
    try {
      fn(s)
    } catch {
      // a listener's failure is its own: the write that notified has already committed
    }
  }
}
