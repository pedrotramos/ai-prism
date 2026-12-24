// F5 (design-2-1 §4.5 client lifecycle): one EventSource per tab, open only while visible and not idle, reopen with ?after=<lastSeq> plus ONE catch-up,
// back off after 3 errors in 60 s, stay closed after bye superseded. Fakes for EventSource, document and window; no real timers.
//
//   node --test client/src/lib/userEvents.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { startUserEvents, onUserEvent, onCatchUp } from './userEvents.ts'

class FakeES {
  static all: FakeES[] = []
  onmessage: ((e: { data: string }) => void) | null = null
  onerror: (() => void) | null = null
  closed = false
  url: string
  constructor(url: string) {
    this.url = url
    FakeES.all.push(this)
  }
  close() { this.closed = true }
  push(o: unknown) { this.onmessage?.({ data: JSON.stringify(o) }) }
  fail() { this.onerror?.() }
}
const first = () => FakeES.all[0]!
function env(o: { visible?: boolean } = {}) {
  FakeES.all = []
  let now = 1_000_000
  const timers = new Map<number, { at: number; fn: () => void }>()
  let id = 0
  const listeners = new Map<string, Array<() => void>>()
  const doc = {
    visibilityState: o.visible === false ? 'hidden' : 'visible',
    addEventListener: (t: string, fn: () => void) => void listeners.set(t, [...(listeners.get(t) ?? []), fn]),
    removeEventListener: (t: string, fn: () => void) => void listeners.set(t, (listeners.get(t) ?? []).filter((x) => x !== fn)),
  }
  const win = {
    setTimeout: (fn: () => void, ms: number) => { timers.set(++id, { at: now + ms, fn }); return id },
    clearTimeout: (h: number) => void timers.delete(h),
  }
  const fire = (t: string) => (listeners.get(t) ?? []).forEach((f) => f())
  const advance = (ms: number) => {
    const end = now + ms
    for (;;) {
      const n = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0]
      if (!n) break
      now = n[1].at; timers.delete(n[0]); n[1].fn()
    }
    now = end
  }
  const stop = startUserEvents({ EventSourceCtor: FakeES as never, doc: doc as never, win: win as never, now: () => now, idleMs: 600_000 })
  return { doc, fire, advance, stop, live: () => FakeES.all.filter((e) => !e.closed), setVisible: (v: boolean) => { doc.visibilityState = v ? 'visible' : 'hidden'; fire('visibilitychange') } }
}
const sched = (seq: number) => ({ type: 'schedule_run_finished', seq, at: 'x', scheduleId: '1', runId: 'r', sessionId: '5', status: 'succeeded' })

test('opens /api/events when visible; none while hidden', () => {
  const h = env({ visible: false })
  assert.equal(FakeES.all.length, 0)
  h.setVisible(true)
  assert.deepEqual(FakeES.all.map((e) => e.url), ['/api/events'])
  h.stop()
})

test('a stored event reaches its subscribers, typed; an invalid frame is dropped; unsubscribe works', () => {
  const h = env()
  const got: number[] = []
  const off = onUserEvent('schedule_run_finished', (e) => got.push(e.seq))
  const other: unknown[] = []
  const off2 = onUserEvent('turn_finished', (e) => other.push(e))
  first().push(sched(1))
  first().push({ type: 'schedule_run_finished', seq: 'nope' })
  first().onmessage?.({ data: 'not json' })
  assert.deepEqual(got, [1])
  assert.deepEqual(other, [])
  off(); off2()
  first().push(sched(2))
  assert.deepEqual(got, [1])
  h.stop()
})

test('hidden closes the stream; visible reopens with ?after=<lastSeq> and runs ONE catch-up', () => {
  const h = env()
  let catchups = 0
  const off = onCatchUp(() => void catchups++)
  first().push(sched(7))
  h.setVisible(false)
  assert.equal(h.live().length, 0)
  h.setVisible(true)
  assert.equal(FakeES.all.at(-1)!.url, '/api/events?after=7')
  assert.equal(catchups, 1)
  off(); h.stop()
})

test('ready{head} moves the cursor (a reset continues from head, not from the old seq)', () => {
  const h = env()
  first().push(sched(40))
  first().push({ type: 'resync', reason: 'reset' })
  first().push({ type: 'ready', v: 1, head: 3 })
  h.setVisible(false); h.setVisible(true)
  assert.equal(FakeES.all.at(-1)!.url, '/api/events?after=3')
  h.stop()
})

test('resync reaches its subscribers (the page reloads its lists once)', () => {
  const h = env()
  const reasons: string[] = []
  const off = onUserEvent('resync', (e) => reasons.push(e.reason))
  first().push({ type: 'resync', reason: 'gap' })
  assert.deepEqual(reasons, ['gap'])
  off(); h.stop()
})

test('no input for idleMs closes the stream; the next input reopens it with the cursor', () => {
  const h = env()
  first().push(sched(2))
  h.advance(600_001)
  assert.equal(h.live().length, 0)
  h.fire('pointerdown')
  assert.equal(h.live().length, 1)
  assert.equal(FakeES.all.at(-1)!.url, '/api/events?after=2')
  h.stop()
})

test('input while open keeps it open past idleMs (activity extends the window)', () => {
  const h = env()
  h.advance(400_000); h.fire('keydown')
  h.advance(400_000)
  assert.equal(h.live().length, 1)
  h.stop()
})

test('3 errors within 60 s back off to 60 s: the native retry is closed and one reopen comes after 60 s', () => {
  const h = env()
  first().fail(); first().fail(); first().fail()
  assert.equal(h.live().length, 0, 'closed: the browser does not hammer')
  h.advance(59_000)
  assert.equal(h.live().length, 0)
  h.advance(2_000)
  assert.equal(h.live().length, 1)
  h.stop()
})

test('a 404 (EVENTS_PUSH=0) or one error alone leaves the native reconnect alone', () => {
  const h = env()
  first().fail()
  assert.equal(h.live().length, 1)
  h.stop()
})

test('bye superseded closes and does NOT reopen by itself (two tabs would ping-pong); a visibility change reopens', () => {
  const h = env()
  first().push({ type: 'bye', reason: 'superseded' })
  assert.equal(h.live().length, 0)
  h.advance(120_000)
  assert.equal(h.live().length, 0)
  h.setVisible(false); h.setVisible(true)
  assert.equal(h.live().length, 1)
  h.stop()
})

test('bye rotate and shutdown are left to the native reconnect (Last-Event-ID); stop() closes and clears every listener', () => {
  const h = env()
  first().push({ type: 'bye', reason: 'rotate' })
  assert.equal(h.live().length, 1)
  h.stop()
  assert.equal(h.live().length, 0)
  h.setVisible(false); h.setVisible(true)
  assert.equal(h.live().length, 0, 'no listener survives stop()')
})

test('frames that arrive before `ready` are a replay (history), frames after it are live', () => {
  const h = env()
  const seen: Array<[number, boolean | undefined]> = []
  const off = onUserEvent('schedule_run_finished', (e, meta) => void seen.push([e.seq, meta?.replay]))
  first().push(sched(1))
  first().push(sched(2))
  first().push({ type: 'ready', v: 1, head: 2 })
  first().push(sched(3))
  assert.deepEqual(seen, [[1, true], [2, true], [3, false]])
  off()
  h.stop()
})

test('a reopen replays what was missed while away as replay, and live again after its `ready`', () => {
  const h = env()
  const seen: Array<[number, boolean | undefined]> = []
  const off = onUserEvent('schedule_run_finished', (e, meta) => void seen.push([e.seq, meta?.replay]))
  first().push({ type: 'ready', v: 1, head: 0 })
  first().push(sched(1))
  h.setVisible(false)
  h.setVisible(true)
  const second = FakeES.all[1]!
  second.push(sched(2))
  second.push({ type: 'ready', v: 1, head: 2 })
  second.push(sched(3))
  assert.deepEqual(seen, [[1, false], [2, true], [3, false]])
  off()
  h.stop()
})

test('a native EventSource reconnect replays missed frames as history until `ready`', () => {
  const h = env()
  const seen: Array<[number, boolean | undefined]> = []
  const off = onUserEvent('schedule_run_finished', (e, meta) => void seen.push([e.seq, meta?.replay]))
  first().push({ type: 'ready', v: 1, head: 0 })
  first().push(sched(1))
  first().fail()
  first().push(sched(2))
  first().push({ type: 'ready', v: 1, head: 2 })
  first().push(sched(3))
  assert.deepEqual(seen, [[1, false], [2, true], [3, false]])
  off()
  h.stop()
})
