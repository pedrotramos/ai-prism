// The write queue behind every studio's save status (useSaveStatus).
//
// Writes run ONE AT A TIME, in the order they were requested: a newer write
// never races an older one to the server, so a slow first PATCH can no longer
// land after (and overwrite) a newer edit. Each write function reads the live
// state when it RUNS, not when it was queued, so a queued autosave still sends
// the latest content.
//
// The visible status follows the newest request only: an older write that
// settles while a newer one is queued never flips the indicator to Saved or
// Couldn't save. `reset()` (a different artifact loaded, or the pending change
// was discarded) also makes every in-flight result stale.
//
// Retry re-runs `retryFn()` — a function that writes the CURRENT state (the
// studio decides what that is) — never the closure of the write that failed,
// so a draft edited after the failure, or a preview the user discarded, is
// saved as it is now / not resurrected.
//
// A 409 <kind>_busy (versioning-v2: another edit holds the artifact; the server says for how long, `retryAfterMs`) is a failed write like any other: the
// studio keeps the edits as typed and shows Couldn't save · Retry. The queue additionally retries ONCE, by itself, after the delay the server named (0.5 s up to the
// lease TTL of 120 s, 2 s when it named none). Only a busy refusal does this, and only once per failure chain: a retry that is refused busy again waits for the user, so a
// long review can never turn into a request loop. A newer write (it already carries the latest edits) or reset() cancels the pending retry.
import { ARTIFACT_LEASE_SECONDS } from '../../../../shared/artifactVersions.ts'

export interface SaveState {
  status: 'idle' | 'saving' | 'saved' | 'error'
  error: string | null
}

export type SaveQueue = ReturnType<typeof createSaveQueue>

/** A timer the queue can cancel (setTimeout in the app, a fake in the tests). */
export type Scheduler = (fn: () => void, ms: number) => { cancel: () => void }
const realSchedule: Scheduler = (fn, ms) => {
  const t = setTimeout(fn, ms)
  return { cancel: () => clearTimeout(t) }
}
const BUSY_RETRY_MIN_MS = 500
// a held lease never reports more than its TTL: the server's own bound, not a second literal (the old 30 s cap retried before a 90 s lease could lapse)
const BUSY_RETRY_MAX_MS = ARTIFACT_LEASE_SECONDS * 1000
const BUSY_RETRY_DEFAULT_MS = 2000

const busyDelay = (e: unknown): number | null => {
  const err = e as { busy?: unknown; retryAfterMs?: unknown } | null
  if (!err || err.busy !== true) return null
  const ms = typeof err.retryAfterMs === 'number' && Number.isFinite(err.retryAfterMs) ? err.retryAfterMs : BUSY_RETRY_DEFAULT_MS
  return Math.min(BUSY_RETRY_MAX_MS, Math.max(BUSY_RETRY_MIN_MS, Math.ceil(ms)))
}

export function createSaveQueue(onState: (state: SaveState) => void, { schedule = realSchedule }: { schedule?: Scheduler } = {}) {
  let tail: Promise<unknown> = Promise.resolve()
  let newest = 0
  let retryFn: (() => unknown) | null = null
  let busyTimer: { cancel: () => void } | null = null
  let autoRetried = false // the one automatic retry of this failure chain has been spent
  let autoRun = false // the write in flight is that retry
  const cancelBusy = () => {
    busyTimer?.cancel()
    busyTimer = null
  }
  const set = (ticket: number, state: SaveState) => {
    if (ticket === newest) onState(state)
  }
  const run = <T>(fn: () => T | Promise<T>): Promise<NonNullable<T> | boolean> => {
    const ticket = ++newest
    cancelBusy() // a newer write carries the latest edits: the pending retry is moot
    const isAuto = autoRun
    autoRun = false
    if (!isAuto) autoRetried = false // a user-initiated write starts a new failure chain
    onState({ status: 'saving', error: null })
    const job = tail.then(async () => {
      try {
        const out = await fn()
        autoRetried = false
        set(ticket, { status: 'saved', error: null })
        return out ?? true
      } catch (e) {
        set(ticket, { status: 'error', error: (e as { message?: string } | null)?.message || String(e) })
        const wait = busyDelay(e)
        if (wait != null && !autoRetried && retryFn && ticket === newest) {
          autoRetried = true
          busyTimer = schedule(() => {
            busyTimer = null
            if (ticket !== newest || !retryFn) return // something newer happened meanwhile
            autoRun = true
            void run(retryFn)
          }, wait)
        }
        return false
      }
    })
    tail = job
    return job
  }
  return {
    run,
    retry: () => (retryFn ? run(retryFn) : Promise.resolve(false)),
    setRetry: (fn: () => unknown) => {
      retryFn = fn
    },
    reset: () => {
      newest++
      cancelBusy()
      autoRetried = false
      onState({ status: 'idle', error: null })
    },
    /** settles once every queued write has (tests and unmount-safe callers) */
    idle: () => tail.then(() => undefined),
  }
}
