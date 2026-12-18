// Live refresh of scheduled runs (live-refresh). The client already knows each active schedule's next_run_at, so it looks again around that moment and at no other:
//   - first look at next_run_at + 20 s, then every 10 s until the run shows up as ended, or about 3 minutes have passed (then it is given up);
//   - nothing due: no timer fires a request (the mount, page-change and focus reads stay as they were);
//   - hidden tab: no look; on visibilitychange (visible) one catch-up look if a run came due meanwhile.
// One read per look however many schedules are due. The watcher owns the timer only; what is read and what is shown is the caller's.
import type { ScheduleItem } from './schedulesApi.ts'

export const FIRST_CHECK_MS = 20_000
export const REPEAT_MS = 10_000
export const WINDOW_MS = 180_000
/** setTimeout cannot take more than ~24 days; a nearer re-evaluation costs no request */
const MAX_WAIT_MS = 3600_000
const INFLIGHT = new Set(['running', 'claimed', 'dispatched'])

export interface WatcherRead {
  schedules: ScheduleItem[]
  unread: string[]
}
interface Options {
  /** one look: the owner's schedules and the unread list */
  read: () => Promise<WatcherRead>
  hidden: () => boolean
  /** a look finished: its result, and the schedules whose due run is now seen as ended */
  onTick: (r: WatcherRead, ended: ScheduleItem[]) => void
}
interface Pending {
  id: string
  due: number
}

export function createScheduleWatcher({ read, hidden, onTick }: Options) {
  const pending = new Map<string, Pending>()
  const closed = new Set<string>() // due runs already seen as ended or given up: never waited for again
  let timer: ReturnType<typeof setTimeout> | null = null
  let lastLook = -Infinity
  let busy = false
  let stopped = false

  const start = (p: Pending) => p.due + FIRST_CHECK_MS
  const end = (p: Pending) => start(p) + WINDOW_MS

  /** takes the schedules from any read (mount, focus, a look): returns those whose awaited run ended */
  function ingest(schedules: ScheduleItem[]): ScheduleItem[] {
    const now = Date.now()
    const byId = new Map(schedules.map((s) => [s.id, s]))
    const ended: ScheduleItem[] = []
    for (const [key, p] of pending) {
      const s = byId.get(p.id)
      const over = !s || s.status !== 'active' || (s.lastRunAt != null && Date.parse(s.lastRunAt) >= p.due - 1000 && !INFLIGHT.has(String(s.lastRunStatus)))
      if (over) {
        pending.delete(key)
        closed.add(key)
        if (s) ended.push(s)
      } else if (now > end(p)) {
        pending.delete(key)
        closed.add(key)
      }
    }
    for (const s of schedules) {
      if (s.status !== 'active' || !s.nextRunAt) continue
      const due = Date.parse(s.nextRunAt)
      if (!Number.isFinite(due)) continue
      const key = `${s.id}@${due}`
      if (pending.has(key) || closed.has(key)) continue
      if (now > due + FIRST_CHECK_MS + WINDOW_MS) continue
      pending.set(key, { id: s.id, due })
    }
    plan()
    return ended
  }

  function plan() {
    if (timer) clearTimeout(timer)
    timer = null
    if (stopped || busy || hidden()) return
    const now = Date.now()
    let wake = Infinity
    for (const [key, p] of pending) {
      const at = lastLook >= start(p) ? lastLook + REPEAT_MS : start(p)
      if (now > end(p) || at > end(p)) {
        pending.delete(key)
        closed.add(key)
        continue
      }
      wake = Math.min(wake, at)
    }
    if (wake === Infinity) return
    timer = setTimeout(() => {
      timer = null
      if (Date.now() >= wake) void look()
      else plan()
    }, Math.min(Math.max(wake - now, 0), MAX_WAIT_MS))
  }

  async function look() {
    if (stopped || busy || hidden()) return
    busy = true
    lastLook = Date.now()
    try {
      const r = await read()
      if (stopped) return
      const ended = ingest(r.schedules)
      onTick(r, ended)
    } catch {
      // a failed look is tried again at the next step of the window
    } finally {
      busy = false
      plan()
    }
  }

  /** the tab hid or showed: no timer while hidden; visible again, one look if a run is in its window */
  function visibilityChanged() {
    if (hidden()) return plan()
    const now = Date.now()
    // also a window that closed while hidden: its run may have ended meanwhile, and this one look finds out (and closes it)
    for (const p of pending.values()) {
      if (now >= start(p)) return void look()
    }
    plan()
  }

  function stop() {
    stopped = true
    if (timer) clearTimeout(timer)
    timer = null
  }

  return { ingest, visibilityChanged, stop }
}
