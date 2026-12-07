// Keep the Lakebase endpoint awake while someone is looking at the app.
//
// The database scales to zero after `lakebase_suspend_timeout` without queries,
// and the server's pool drains after PG_POOL_IDLE_TIMEOUT_MS. A tab that is open
// and visible, but idle, would otherwise let the endpoint suspend and make the
// next click pay a cold start. So a visible tab pings GET /api/keepalive every
// few minutes; the server throttles that to one `SELECT 1` per few minutes.
// Hidden tabs don't ping, and coming back to a tab pings if the last ping is
// stale. Returns a stop function.
//
// D52: a visible tab nobody touches must not keep the database awake all night.
// After KEEPALIVE_IDLE_MS without input (pointer, keys, wheel, touch) the pings
// stop, so Lakebase can suspend; the first input afterwards pings at once.
export const KEEPALIVE_INTERVAL_MS = 4 * 60 * 1000
export const KEEPALIVE_IDLE_MS = 10 * 60 * 1000
/** What counts as the user being there. `mousemove` is left out on purpose: a mouse resting on a desk jiggles; deliberate input is what counts. */
export const KEEPALIVE_INPUT_EVENTS = ['pointerdown', 'keydown', 'wheel', 'touchstart'] as const

interface KeepAliveOptions {
  intervalMs?: number
  /** no input for this long = idle: the pings stop until the next input */
  idleMs?: number
  doc?: {
    visibilityState: string
    addEventListener: (type: string, fn: () => void, opts?: boolean | { passive?: boolean; capture?: boolean }) => unknown
    removeEventListener: (type: string, fn: () => void, opts?: boolean | { passive?: boolean; capture?: boolean }) => unknown
  } | null
  win?: { setInterval: (fn: () => void, ms: number) => number; clearInterval: (id: number) => void } | null
  ping?: () => Promise<unknown> | unknown
  now?: () => number
}

export function startDbKeepAlive({
  intervalMs = KEEPALIVE_INTERVAL_MS,
  idleMs = KEEPALIVE_IDLE_MS,
  doc = typeof document !== 'undefined' ? document : null,
  win = typeof window !== 'undefined' ? window : null,
  ping = () => fetch('/api/keepalive', { cache: 'no-store', credentials: 'same-origin' }),
  now = () => Date.now(),
}: KeepAliveOptions = {}): () => void {
  if (!doc || !win) return () => {}
  let lastPingAt: number | null = null
  let lastInputAt = now()
  const maybePing = () => {
    if (doc.visibilityState !== 'visible') return
    const t = now()
    if (t - lastInputAt >= idleMs) return // idle: let the database suspend
    // 10% slack: timer jitter must not skip the tick that lands on the interval
    if (lastPingAt !== null && t - lastPingAt < intervalMs * 0.9) return
    lastPingAt = t
    Promise.resolve()
      .then(ping)
      .catch(() => {
        // best-effort: a failed ping only means the next one comes sooner
        lastPingAt = null
      })
  }
  // Input only stamps the time (cheap: pointer and key events are frequent); it pings at once only when it ends an idle spell.
  const onInput = () => {
    const t = now()
    const wasIdle = t - lastInputAt >= idleMs
    lastInputAt = t
    if (wasIdle) {
      lastPingAt = null // the first input after idle pings at once, whatever the last ping's age: the throttle is for the ticks
      maybePing()
    }
  }
  const timer = win.setInterval(maybePing, intervalMs)
  doc.addEventListener('visibilitychange', maybePing)
  for (const type of KEEPALIVE_INPUT_EVENTS) doc.addEventListener(type, onInput, { passive: true, capture: true })
  return () => {
    win.clearInterval(timer)
    doc.removeEventListener('visibilitychange', maybePing)
    for (const type of KEEPALIVE_INPUT_EVENTS) doc.removeEventListener(type, onInput, { capture: true })
  }
}
