import { test } from 'node:test'
import assert from 'node:assert/strict'
import { startDbKeepAlive, KEEPALIVE_INTERVAL_MS, KEEPALIVE_INPUT_EVENTS } from './keepAlive.ts'

const IDLE_MS = 10 * 60 * 1000

// Minimal fake of the window/document surface the module uses.
function fakeEnv() {
  const listeners: { type: string; fn: () => void }[] = []
  const timers: ({ fn: () => void; ms: number } | null)[] = []
  const doc = {
    visibilityState: 'visible',
    addEventListener: (type: string, fn: () => void) => listeners.push({ type, fn }),
    removeEventListener: (type: string, fn: () => void) => {
      const i = listeners.findIndex((l) => l.type === type && l.fn === fn)
      if (i >= 0) listeners.splice(i, 1)
    },
    fire(type: string) {
      for (const l of listeners.filter((x) => x.type === type)) l.fn()
    },
    listenerCount: () => listeners.length,
  }
  const win = {
    setInterval: (fn: () => void, ms: number) => {
      timers.push({ fn, ms })
      return timers.length
    },
    clearInterval: (id: number) => {
      timers[id - 1] = null
    },
    tick: () => timers.forEach((t) => t?.fn()),
    timers,
  }
  return { doc, win }
}

const flush = () => new Promise((r) => setImmediate(r))

test('a visible tab pings on each interval tick', async () => {
  const { doc, win } = fakeEnv()
  let clock = 0
  let pings = 0
  startDbKeepAlive({ doc, win, now: () => clock, ping: async () => pings++ })
  assert.equal(win.timers[0]!.ms, KEEPALIVE_INTERVAL_MS)
  win.tick()
  await flush()
  assert.equal(pings, 1)
  clock += KEEPALIVE_INTERVAL_MS
  win.tick()
  await flush()
  assert.equal(pings, 2)
})

test('a hidden tab does not ping', async () => {
  const { doc, win } = fakeEnv()
  let pings = 0
  doc.visibilityState = 'hidden'
  startDbKeepAlive({ doc, win, now: () => 0, ping: async () => pings++ })
  win.tick()
  doc.fire('visibilitychange')
  await flush()
  assert.equal(pings, 0)
})

test('returning to a tab pings only when the last ping is stale', async () => {
  const { doc, win } = fakeEnv()
  let clock = 0
  let pings = 0
  startDbKeepAlive({ doc, win, now: () => clock, ping: async () => pings++ })
  doc.fire('visibilitychange') // first: no ping yet, so it pings
  await flush()
  assert.equal(pings, 1)
  clock += 60_000
  doc.fire('visibilitychange') // fresh: skipped
  await flush()
  assert.equal(pings, 1)
  clock += KEEPALIVE_INTERVAL_MS
  doc.fire('visibilitychange') // stale: pings again
  await flush()
  assert.equal(pings, 2)
})

test('a failed ping is retried on the next opportunity', async () => {
  const { doc, win } = fakeEnv()
  let clock = 0
  let calls = 0
  startDbKeepAlive({
    doc,
    win,
    now: () => clock,
    ping: async () => {
      calls++
      if (calls === 1) throw new Error('offline')
    },
  })
  doc.fire('visibilitychange')
  await flush()
  doc.fire('visibilitychange') // no time has passed: retried because the last one failed
  await flush()
  assert.equal(calls, 2)
})

test('stop clears the timer and the listener', () => {
  const { doc, win } = fakeEnv()
  const stop = startDbKeepAlive({ doc, win, now: () => 0, ping: async () => {} })
  assert.equal(doc.listenerCount(), 1 + KEEPALIVE_INPUT_EVENTS.length) // visibilitychange + the input events
  stop()
  assert.equal(doc.listenerCount(), 0)
  assert.equal(win.timers[0], null)
})

// D52: a tab left open must stop pinging once the user is idle, so Lakebase can suspend.
test('after the idle window with no input the ticks stop pinging (requests counted, not timed)', async () => {
  const { doc, win } = fakeEnv()
  let clock = 0
  let pings = 0
  startDbKeepAlive({ doc, win, now: () => clock, ping: async () => pings++, idleMs: IDLE_MS })
  for (let i = 0; i < 12; i++) {
    clock += KEEPALIVE_INTERVAL_MS
    win.tick()
    await flush()
  }
  // 48 min with no input: pings at 4 and 8 min only (the third tick, at 12 min, is past the 10 min window)
  assert.equal(pings, 2)
})

test('input keeps the tab alive: pings continue while the user is active', async () => {
  const { doc, win } = fakeEnv()
  let clock = 0
  let pings = 0
  startDbKeepAlive({ doc, win, now: () => clock, ping: async () => pings++, idleMs: IDLE_MS })
  for (let i = 0; i < 6; i++) {
    clock += KEEPALIVE_INTERVAL_MS
    doc.fire('keydown')
    win.tick()
    await flush()
  }
  assert.equal(pings, 6)
})

test('input after being idle resumes the keep-alive at once, not at the next tick', async () => {
  const { doc, win } = fakeEnv()
  let clock = 0
  let pings = 0
  startDbKeepAlive({ doc, win, now: () => clock, ping: async () => pings++, idleMs: IDLE_MS })
  for (let i = 0; i < 6; i++) {
    clock += KEEPALIVE_INTERVAL_MS
    win.tick()
    await flush()
  }
  const idlePings = pings
  clock += KEEPALIVE_INTERVAL_MS
  win.tick()
  await flush()
  assert.equal(pings, idlePings, 'idle: the tick pings nothing')
  doc.fire('pointerdown')
  await flush()
  assert.equal(pings, idlePings + 1, 'the first input pings immediately')
  doc.fire('pointerdown')
  await flush()
  assert.equal(pings, idlePings + 1, 'and the ping stays throttled')
})

test('the input listeners are removed by the stop function', () => {
  const { doc, win } = fakeEnv()
  const stop = startDbKeepAlive({ doc, win, ping: async () => {}, idleMs: IDLE_MS })
  assert.ok(doc.listenerCount() > 1)
  stop()
  assert.equal(doc.listenerCount(), 0)
})

test('input at the idle threshold resumes immediately even when the previous ping is still inside the interval', async () => {
  const { doc, win } = fakeEnv()
  let clock = 0
  let pings = 0
  startDbKeepAlive({ doc, win, now: () => clock, ping: async () => pings++, idleMs: IDLE_MS })

  clock += KEEPALIVE_INTERVAL_MS
  win.tick()
  await flush()
  clock += KEEPALIVE_INTERVAL_MS
  win.tick()
  await flush()
  assert.equal(pings, 2)

  clock += 2 * 60 * 1000 // exactly 10 minutes since the last input; only 2 minutes since the last ping
  doc.fire('pointerdown')
  await flush()
  assert.equal(pings, 3, 'the first input after idle resumes the keep-alive immediately')
})
