import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRunTracker, followRun, FOLLOW_BACKOFF_MS } from './turnFollow.ts'

// A scripted attach: each call to attach() plays the next script (frames, then how the connection ends).
type Frame = { id: number | null; ev: { type: string; [k: string]: unknown } }
type Leg = { frames: Frame[]; end: 'close' | 'throw' | 'hold' | { status: number } }
function harness(legs: Leg[]) {
  const afters: number[] = []
  const sleeps: number[] = []
  const seen: Frame[] = []
  let i = 0
  const deps = {
    async attach(_runId: string, after: number, onFrame: (ev: any, id: number | null) => void, signal: AbortSignal) {
      afters.push(after)
      const leg = legs[i++] ?? { frames: [], end: 'close' as const }
      if (typeof leg.end === 'object') throw Object.assign(new Error(`HTTP ${leg.end.status}`), { status: leg.end.status })
      for (const f of leg.frames) onFrame(f.ev, f.id)
      if (leg.end === 'throw') throw new TypeError('network down')
      if (leg.end === 'hold') await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
    },
    sleep: async (ms: number) => {
      sleeps.push(ms)
    },
  }
  return { deps, afters, sleeps, seen, onFrame: (ev: any, id: number | null) => seen.push({ id, ev }) }
}
const tok = (id: number, value: string): Frame => ({ id, ev: { type: 'token', value } })
const end = (status: string): Frame => ({ id: null, ev: { type: 'run_end', status } })

test('a network blip re-attaches with after=lastSeq and no frame is delivered twice', async () => {
  const h = harness([
    { frames: [tok(1, 'a'), tok(2, 'b')], end: 'throw' },
    { frames: [tok(2, 'b'), tok(3, 'c'), end('succeeded')], end: 'close' }, // the server replayed seq 2 too: it must be dropped
  ])
  const r = await followRun(h.deps, { runId: 'r1', after: 0, onFrame: h.onFrame, signal: new AbortController().signal })
  assert.deepEqual(h.afters, [0, 2])
  assert.deepEqual(h.seen.filter((f) => f.ev.type === 'token').map((f) => f.ev.value), ['a', 'b', 'c'])
  assert.equal(r.status, 'succeeded')
  assert.equal(r.lastSeq, 3)
})

test('a connection that closes without run_end is re-attached, with the backoff counted (not timed)', async () => {
  const h = harness([{ frames: [tok(1, 'a')], end: 'close' }, { frames: [], end: 'close' }, { frames: [tok(2, 'b'), end('failed')], end: 'close' }])
  const r = await followRun(h.deps, { runId: 'r1', after: 0, onFrame: h.onFrame, signal: new AbortController().signal })
  assert.deepEqual(h.afters, [0, 1, 1])
  assert.equal(h.sleeps.length, 2)
  assert.equal(r.status, 'failed')
})

test('progress resets the failure budget; no progress gives up as unreachable after the whole backoff list', async () => {
  const h = harness([])
  const r = await followRun(h.deps, { runId: 'r1', after: 4, onFrame: h.onFrame, signal: new AbortController().signal })
  assert.equal(r.status, 'unreachable')
  assert.deepEqual(h.sleeps, FOLLOW_BACKOFF_MS)
  assert.equal(h.afters.length, FOLLOW_BACKOFF_MS.length + 1)
  assert.ok(h.afters.every((a) => a === 4))
})

test('a 404 means the run is gone: no retry', async () => {
  const h = harness([{ frames: [], end: { status: 404 } }])
  const r = await followRun(h.deps, { runId: 'r1', after: 0, onFrame: h.onFrame, signal: new AbortController().signal })
  assert.equal(r.status, 'gone')
  assert.equal(h.afters.length, 1)
})

test('kick() drops the current connection and re-attaches at once from lastSeq (visibilitychange)', async () => {
  const h = harness([{ frames: [tok(1, 'a'), tok(2, 'b')], end: 'hold' }, { frames: [tok(3, 'c'), end('succeeded')], end: 'close' }])
  const kick: { current: (() => void) | null } = { current: null }
  const p = followRun(h.deps, { runId: 'r1', after: 0, onFrame: h.onFrame, signal: new AbortController().signal, kick })
  await new Promise((r) => setImmediate(r))
  assert.ok(kick.current, 'kick is armed while attached')
  kick.current!()
  const r = await p
  assert.deepEqual(h.afters, [0, 2])
  assert.deepEqual(h.sleeps, [], 'a kick does not wait')
  assert.equal(r.status, 'succeeded')
})

test('aborting the signal ends the follow as aborted and attaches no more', async () => {
  const h = harness([{ frames: [tok(1, 'a')], end: 'hold' }])
  const ctrl = new AbortController()
  const p = followRun(h.deps, { runId: 'r1', after: 0, onFrame: h.onFrame, signal: ctrl.signal })
  await new Promise((r) => setImmediate(r))
  ctrl.abort()
  assert.equal((await p).status, 'aborted')
  assert.equal(h.afters.length, 1)
})

test('the run tracker keeps runId, lastSeq and whether the turn finished', () => {
  const t = createRunTracker()
  assert.equal(t.onFrame({ type: 'run', runId: 'abc', seq: 1 }, 1), true)
  assert.equal(t.runId, 'abc')
  t.onFrame({ type: 'token', value: 'x' }, 2)
  assert.equal(t.onFrame({ type: 'token', value: 'x' }, 2), false, 'a replayed seq is not new')
  assert.equal(t.lastSeq, 2)
  assert.equal(t.done, false)
  t.onFrame({ type: 'done' }, 3)
  assert.equal(t.done, true)
})
