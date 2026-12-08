// design-agents §6.10: the run clock. C1-C12. Time is virtual (fakeTime), budgets are in ms, nothing reads wall time.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRunClock } from './runClock.ts'
import type { ClockSource, Expiry, RunClockBudgets } from './runClock.ts'
import { fakeTime } from './fakeTime.ts'

const BIG: RunClockBudgets = { nodeMs: 1e9, runActiveMs: 1e9, waitMs: 1e9, wallMs: Infinity }
const mk = (b: Partial<RunClockBudgets> = {}, ft = fakeTime()) => {
  const expired: { e: Expiry; at: number }[] = []
  const clock = createRunClock(ft, { ...BIG, ...b }, (e) => expired.push({ e, at: ft.now() }))
  return { ft, clock, expired }
}

test('C1: a node active for 30', async () => {
  const { ft, clock } = mk()
  clock.startActive('a')
  await ft.advance(30)
  assert.deepEqual(clock.stopActive('a'), { wallMs: 30, activeMs: 30, waitMs: 0 })
  assert.deepEqual(clock.run(), { wallMs: 30, activeMs: 30, waitMs: 0 })
})

test('C2: active 10, wait 50, active 5', async () => {
  const { ft, clock } = mk()
  clock.startActive('a')
  await ft.advance(10)
  const h = clock.beginWait('a')
  await ft.advance(50)
  clock.endWait(h)
  await ft.advance(5)
  assert.deepEqual(clock.stopActive('a'), { wallMs: 65, activeMs: 15, waitMs: 50 })
  assert.deepEqual(clock.run(), { wallMs: 65, activeMs: 15, waitMs: 50 })
})

test('C3: nested waits in one node count once', async () => {
  const { ft, clock } = mk()
  clock.startActive('a')
  await ft.advance(10)
  const h1 = clock.beginWait('a')
  await ft.advance(10)
  const h2 = clock.beginWait('a')
  await ft.advance(10)
  clock.endWait(h1)
  await ft.advance(10)
  clock.endWait(h2)
  assert.equal(clock.node('a').waitMs, 30)
})

test('C4: two nodes waiting over the same interval count once for the run', async () => {
  const { ft, clock } = mk()
  clock.startActive('a')
  clock.startActive('b')
  const ha = clock.beginWait('a')
  const hb = clock.beginWait('b')
  await ft.advance(40)
  clock.endWait(ha)
  clock.endWait(hb)
  assert.equal(clock.run().waitMs, 40)
  assert.equal(clock.node('a').waitMs, 40)
  assert.equal(clock.node('b').waitMs, 40)
})

test('C5: a wait while another node works counts zero for the run', async () => {
  const { ft, clock } = mk()
  clock.startActive('a')
  const ha = clock.beginWait('a')
  await ft.advance(10)
  clock.startActive('b')
  await ft.advance(20)
  clock.stopActive('b')
  await ft.advance(10)
  clock.endWait(ha)
  assert.equal(clock.run().waitMs, 20)
  assert.equal(clock.run().activeMs, 20)
  assert.equal(clock.node('a').waitMs, 40)
  assert.equal(clock.node('b').activeMs, 20)
})

test('C6: endWait twice, stopActive with a wait open, stopActive twice', async () => {
  const { ft, clock } = mk()
  clock.startActive('a')
  const h = clock.beginWait('a')
  await ft.advance(10)
  clock.endWait(h)
  const once = clock.run()
  clock.endWait(h)
  assert.deepEqual(clock.run(), once)
  clock.startActive('b')
  const hb = clock.beginWait('b')
  await ft.advance(7)
  const t = clock.stopActive('b')
  assert.deepEqual(t, { wallMs: 7, activeMs: 0, waitMs: 7 })
  await ft.advance(100)
  assert.deepEqual(clock.stopActive('b'), t)
  clock.endWait(hb)
  assert.deepEqual(clock.node('b'), t)
})

test('C7: no expiry during a wait; node_timeout exactly 10 after the resume', async () => {
  const { ft, clock, expired } = mk({ nodeMs: 20 })
  clock.startActive('a')
  await ft.advance(10)
  const h = clock.beginWait('a')
  await ft.advance(1000)
  assert.equal(expired.length, 0)
  clock.endWait(h)
  const resumedAt = ft.now()
  await ft.advance(50)
  const got = [...expired]
  assert.equal(got.length, 1)
  assert.deepEqual(got[0]!.e, { code: 'node_timeout', nodeId: 'a' })
  assert.equal(got[0]!.at - resumedAt, 10)
})

test('C8: an alarm that fires while now is frozen expires nothing and re-arms', () => {
  let now = 0
  const armed = new Map<number, () => void>()
  let seq = 0
  const src: ClockSource = { now: () => now, setTimer: (fn) => (armed.set(++seq, fn), seq), clearTimer: (h) => void armed.delete(h as number) }
  const expired: Expiry[] = []
  const clock = createRunClock(src, { ...BIG, nodeMs: 20 }, (e) => expired.push(e))
  clock.startActive('a')
  assert.equal(armed.size, 1)
  const fireNext = () => {
    const [id, fn] = [...armed][0]!
    armed.delete(id) // a timer that fires is consumed
    fn()
  }
  fireNext()
  assert.deepEqual(expired, [])
  assert.equal(armed.size, 1)
  now = 20
  fireNext()
  assert.deepEqual(expired, [{ code: 'node_timeout', nodeId: 'a' }])
})

test('C9: one reading crossing several budgets takes the precedence', () => {
  let now = 0
  const src: ClockSource = { now: () => now, setTimer: () => 1, clearTimer: () => {} }
  const a = createRunClock(src, { ...BIG, nodeMs: 20, runActiveMs: 30 }, () => {})
  a.startActive('n')
  now = 50
  assert.deepEqual(a.check(), { code: 'run_timeout' })
  now = 0
  const b = createRunClock(src, { ...BIG, runActiveMs: 30, wallMs: 40 }, () => {})
  b.startActive('n')
  now = 50
  assert.deepEqual(b.check(), { code: 'run_deadline' })
})

test('C10: a clock that steps backwards never makes a meter negative', () => {
  let now = 0
  const src: ClockSource = { now: () => now, setTimer: () => 1, clearTimer: () => {} }
  const clock = createRunClock(src, BIG, () => {})
  clock.startActive('a')
  now = 10
  assert.equal(clock.node('a').activeMs, 10)
  now = 5
  assert.equal(clock.node('a').activeMs, 10)
  now = 12
  assert.equal(clock.node('a').activeMs, 17)
})

test('C11: dispose clears the alarm and freezes the readings', async () => {
  const { ft, clock } = mk({ nodeMs: 20 })
  clock.startActive('a')
  assert.equal(ft.pending(), 1)
  await ft.advance(5)
  clock.dispose()
  assert.equal(ft.pending(), 0)
  const frozen = clock.run()
  await ft.advance(100)
  clock.startActive('b')
  clock.beginWait('b')
  assert.deepEqual(clock.run(), frozen)
  assert.equal(ft.pending(), 0)
})

test('C12: 200 seeded random sequences keep I1, I2 and I3', async () => {
  let seed = 12345
  const rnd = (n: number) => ((seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff), seed % n)
  for (let round = 0; round < 200; round++) {
    const { ft, clock } = mk({ nodeMs: 1e9 })
    const open: string[] = []
    const handles: { h: ReturnType<typeof clock.beginWait>; node: string }[] = []
    const prevNode = new Map<string, number[]>()
    let prevRun = [0, 0, 0]
    let n = 0
    for (let step = 0; step < 25; step++) {
      const op = rnd(5)
      if (op === 0 || open.length === 0) {
        const id = `n${n++}`
        clock.startActive(id)
        open.push(id)
      } else if (op === 1) {
        const id = open[rnd(open.length)]!
        handles.push({ h: clock.beginWait(id), node: id })
      } else if (op === 2 && handles.length) {
        clock.endWait(handles[rnd(handles.length)]!.h)
      } else if (op === 3) {
        const i = rnd(open.length)
        clock.stopActive(open[i]!)
        open.splice(i, 1)
      } else {
        await ft.advance(rnd(30))
      }
      const run = clock.run()
      assert.equal(run.activeMs + run.waitMs, run.wallMs, 'I1')
      assert.ok(run.activeMs >= prevRun[1]! && run.waitMs >= prevRun[2]! && run.wallMs >= prevRun[0]!, 'I3 monotonic run')
      prevRun = [run.wallMs, run.activeMs, run.waitMs]
      let sumWait = 0
      for (let i = 0; i < n; i++) {
        const t = clock.node(`n${i}`)
        assert.equal(t.activeMs + t.waitMs, t.wallMs, 'I2')
        assert.ok(t.activeMs >= 0 && t.waitMs >= 0)
        const p = prevNode.get(`n${i}`) ?? [0, 0]
        assert.ok(t.activeMs >= p[0]! && t.waitMs >= p[1]!, 'I3 monotonic node')
        prevNode.set(`n${i}`, [t.activeMs, t.waitMs])
        sumWait += t.waitMs
      }
      assert.ok(run.waitMs <= Math.min(sumWait, run.wallMs), 'I3 overlap counted once')
    }
    clock.dispose()
    assert.equal(ft.pending(), 0)
  }
})
