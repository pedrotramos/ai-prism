// Test-only virtual time for the run clock (design-agents §6.10). Named without `.test` so tests/run.mjs does not collect it.
// `now`, `setTimer` and `clearTimer` share one virtual clock, so a test that fakes time fakes the timers with it: a timer can
// only fire when `advance` moves the clock past it, never by real time.
export interface FakeTime {
  now: () => number
  setTimer: (fn: () => void, ms: number) => unknown
  clearTimer: (h: unknown) => void
  /** moves the clock forward; due timers fire in time order (ties in arming order) with the microtasks flushed in between */
  advance: (ms: number) => Promise<void>
  /** timers armed and not yet fired or cleared */
  pending: () => number
}

const flush = async () => {
  for (let i = 0; i < 3; i++) await new Promise<void>((r) => setImmediate(r))
}

export function fakeTime(start = 0): FakeTime {
  let t = start
  let seq = 0
  const timers = new Map<number, { at: number; fn: () => void }>()
  return {
    now: () => t,
    setTimer: (fn, ms) => {
      const id = ++seq
      timers.set(id, { at: t + Math.max(0, ms), fn })
      return id
    },
    clearTimer: (h) => {
      timers.delete(h as number)
    },
    pending: () => timers.size,
    advance: async (ms) => {
      const target = t + ms
      for (;;) {
        await flush()
        let best: number | null = null
        for (const [id, tm] of timers) if (tm.at <= target && (best === null || tm.at < timers.get(best)!.at)) best = id
        if (best === null) break
        const tm = timers.get(best)!
        timers.delete(best)
        t = Math.max(t, tm.at)
        tm.fn()
      }
      t = target
      await flush()
    },
  }
}
