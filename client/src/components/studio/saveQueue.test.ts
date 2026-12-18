// Behaviour of the studios' write queue (QA W2-8 r1, findings 3 and 4).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createSaveQueue } from './saveQueue.ts'
import type { SaveState } from './saveQueue.ts'

const deferred = () => {
  let resolve!: (value?: unknown) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise((res, rej) => ((resolve = res), (reject = rej)))
  return { promise, resolve, reject }
}
const tick = () => new Promise((r) => setImmediate(r))

test('writes run one at a time, in request order, each reading the state when it runs', async () => {
  const states: string[] = []
  const q = createSaveQueue((s) => states.push(s.status))
  let content = 'first edit'
  const server: string[] = []
  const first = deferred()
  let started = 0
  const write = async () => {
    started++
    const sent = content // read at run time
    if (started === 1) await first.promise
    server.push(sent)
  }
  const a = q.run(write)
  await tick()
  content = 'newer edit'
  const b = q.run(write)
  await tick()
  assert.equal(started, 1, 'the newer write waits for the older one')
  first.resolve()
  await Promise.all([a, b])
  assert.deepEqual(server, ['first edit', 'newer edit'], 'the newer content lands last')
  assert.equal(states.at(-1), 'saved')
})

test('the status follows the newest request: an older failure never shows over a newer save', async () => {
  const states: SaveState[] = []
  const q = createSaveQueue((s) => states.push(s))
  const older = q.run(async () => {
    throw new Error('HTTP 500')
  })
  const newer = q.run(async () => true)
  assert.equal(await older, false)
  assert.equal(await newer, true)
  assert.equal(states.at(-1)!.status, 'saved')
  assert.ok(!states.some((s) => s.status === 'error'), 'the stale failure was not shown')
})

test('Retry runs the current-state writer, not the closure that failed', async () => {
  const states: SaveState[] = []
  const q = createSaveQueue((s) => states.push(s))
  const server: string[] = []
  let draft = 'first draft'
  const failing = 'first draft'
  assert.equal(
    await q.run(async () => {
      throw new Error(`HTTP 500 for ${failing}`)
    }),
    false,
  )
  assert.equal(states.at(-1)!.status, 'error')
  draft = 'latest draft'
  q.setRetry(async () => {
    server.push(draft)
    return true
  })
  assert.equal(await q.retry(), true)
  assert.deepEqual(server, ['latest draft'])
  assert.equal(states.at(-1)!.status, 'saved')
})

test('reset makes in-flight results stale and clears a failure', async () => {
  const states: string[] = []
  const q = createSaveQueue((s) => states.push(s.status))
  const hold = deferred()
  const p = q.run(async () => {
    await hold.promise
    throw new Error('HTTP 500')
  })
  q.reset()
  hold.resolve()
  await p
  assert.equal(states.at(-1), 'idle', 'a write for content that is gone does not resurface its error')
  assert.equal(await q.retry(), false, 'nothing to retry without a current-state writer')
})

// ---- versioning-v2: a 409 <kind>_busy keeps the edits, never loops, and retries ONCE after retryAfterMs -------------------------------------------

const busyError = (retryAfterMs: number) => Object.assign(new Error('busy'), { busy: true, status: 409, retryAfterMs })
function fakeTimers() {
  const pending: { fn: () => void; ms: number; cancelled: boolean }[] = []
  return {
    pending,
    schedule: (fn: () => void, ms: number) => {
      const t = { fn, ms, cancelled: false }
      pending.push(t)
      return { cancel: () => (t.cancelled = true) }
    },
    live: () => pending.filter((t) => !t.cancelled),
  }
}

test('a busy refusal leaves the write failed (the edits stay, Retry is offered) and retries exactly once after retryAfterMs', async () => {
  const timers = fakeTimers()
  const states: SaveState[] = []
  const q = createSaveQueue((s) => states.push(s), { schedule: timers.schedule })
  let attempts = 0
  const write = async () => {
    attempts++
    if (attempts === 1) throw busyError(4000)
    return true
  }
  q.setRetry(write)
  assert.equal(await q.run(write), false)
  assert.equal(states.at(-1)!.status, 'error', 'still not saved: the studio keeps the edit dirty')
  assert.deepEqual(timers.live().map((t) => t.ms), [4000], 'one retry, after what the server said')
  timers.live()[0]!.fn()
  await q.idle()
  assert.equal(attempts, 2)
  assert.equal(states.at(-1)!.status, 'saved', 'the one retry landed')
})

test('a second busy answer does NOT schedule another retry (no loop); a user-initiated write or a success re-arms the single retry', async () => {
  const timers = fakeTimers()
  const q = createSaveQueue(() => {}, { schedule: timers.schedule })
  let mode: 'busy' | 'ok' = 'busy'
  let attempts = 0
  const write = async () => {
    attempts++
    if (mode === 'busy') throw busyError(1000)
    return true
  }
  q.setRetry(write)
  await q.run(write)
  assert.equal(timers.live().length, 1)
  timers.live()[0]!.fn()
  await q.idle()
  assert.equal(attempts, 2)
  assert.equal(timers.live().length, 1, 'the retry failed busy again: nothing new was scheduled (only the spent first timer remains)')
  assert.equal(timers.pending.length, 1)
  // the user edits again: that is a new write, which gets its own single retry
  await q.run(write)
  assert.equal(timers.pending.length, 2)
  mode = 'ok'
  timers.live().at(-1)!.fn()
  await q.idle()
  assert.equal(attempts, 4)
})

test('the pending retry is cancelled by reset() and by a newer write (which already carries the latest edits)', async () => {
  const timers = fakeTimers()
  const q = createSaveQueue(() => {}, { schedule: timers.schedule })
  let fail = true
  const write = async () => {
    if (fail) throw busyError(2000)
    return true
  }
  q.setRetry(write)
  await q.run(write)
  assert.equal(timers.live().length, 1)
  q.reset()
  assert.equal(timers.live().length, 0, 'reset cancels it')
  await q.run(write)
  assert.equal(timers.live().length, 1)
  fail = false
  await q.run(write)
  assert.equal(timers.live().length, 0, 'a newer write cancels it')
})

test('only a busy refusal retries on its own: a conflict, a budget and a network error never do; the delay is clamped to 0.5 s - the lease TTL (120 s) and defaults to 2 s', async () => {
  const timers = fakeTimers()
  const q = createSaveQueue(() => {}, { schedule: timers.schedule })
  q.setRetry(async () => true)
  await q.run(async () => { throw Object.assign(new Error('conflict'), { status: 409, conflict: {} }) })
  await q.run(async () => { throw new Error('network') })
  assert.equal(timers.pending.length, 0)
  for (const [given, want] of [[10, 500], [90_000, 90_000], [120_000, 120_000], [121_000, 120_000], [1e12, 120_000], [undefined, 2000], ['x', 2000], [-5, 500]] as const) {
    await q.run(async () => { throw Object.assign(new Error('busy'), { busy: true, retryAfterMs: given }) })
    assert.equal(timers.live().at(-1)!.ms, want, String(given))
    q.reset()
  }
})

test('QA B2: a valid server retryAfterMs (a held lease reports up to its 120 s) is honoured as given, not shortened to 30 s: the one automatic retry lands AFTER the lease can lapse', async () => {
  const timers = fakeTimers()
  const q = createSaveQueue(() => {}, { schedule: timers.schedule })
  q.setRetry(async () => true)
  await q.run(async () => { throw busyError(90_000) })
  assert.deepEqual(timers.live().map((t) => t.ms), [90_000], 'retry at the server-provided lease deadline')
})
