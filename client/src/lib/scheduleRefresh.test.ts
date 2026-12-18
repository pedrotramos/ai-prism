// live-refresh: the client knows each active schedule's next_run_at, so it looks again around the due time and at no other time. Fake timers, a counted read.
//
//   node --test client/src/lib/scheduleRefresh.test.ts
import test, { mock } from 'node:test'
import assert from 'node:assert/strict'
import { createScheduleWatcher, FIRST_CHECK_MS, REPEAT_MS, WINDOW_MS } from './scheduleRefresh.ts'

const T0 = Date.parse('2026-12-18T12:00:00.000Z')
const sched = (id: string, over: Record<string, unknown> = {}) => ({ id, status: 'active', nextRunAt: new Date(T0 + 60_000).toISOString(), lastRunAt: null, lastRunStatus: null, ...over }) as never
const flush = async () => {
  for (let i = 0; i < 8; i++) await Promise.resolve()
}

function setup(readImpl?: () => { schedules: unknown[]; unread: string[] }) {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: T0 })
  let hidden = false
  const calls: number[] = []
  const ticks: { ended: string[] }[] = []
  const w = createScheduleWatcher({
    read: async () => {
      calls.push(Date.now() - T0)
      return (readImpl ? readImpl() : { schedules: [sched('1')], unread: [] }) as never
    },
    hidden: () => hidden,
    onTick: (_r, ended) => ticks.push({ ended: ended.map((e) => e.id) }),
  })
  return { w, calls, ticks, setHidden: (h: boolean) => (hidden = h) }
}
const advance = async (ms: number) => {
  // in small steps so a timer armed by a finished read is seen
  for (let left = ms; left > 0; left -= 1000) {
    mock.timers.tick(Math.min(1000, left))
    await flush()
  }
}

test('nothing due: no request at all, however long the tab stays open', async (t) => {
  t.after(() => mock.timers.reset())
  const { w, calls } = setup()
  w.ingest([sched('1', { nextRunAt: new Date(T0 + 6 * 3600_000).toISOString() }), sched('2', { status: 'paused_user', nextRunAt: new Date(T0 + 1000).toISOString() }), sched('3', { nextRunAt: null })])
  await advance(10 * 60_000)
  assert.equal(calls.length, 0)
  w.stop()
})

test('a due run is looked at once at next_run_at + 20 s, and no earlier', async (t) => {
  t.after(() => mock.timers.reset())
  const { w, calls } = setup(() => ({ schedules: [sched('1', { nextRunAt: new Date(T0 + 86_400_000).toISOString(), lastRunAt: new Date(T0 + 60_000).toISOString(), lastRunStatus: 'succeeded' })], unread: ['s1'] }))
  w.ingest([sched('1')])
  await advance(60_000 + FIRST_CHECK_MS - 2000)
  assert.equal(calls.length, 0, 'not before the first check')
  await advance(4000)
  assert.deepEqual(calls, [60_000 + FIRST_CHECK_MS])
  await advance(5 * 60_000)
  assert.equal(calls.length, 1, 'the run ended: the checks stop')
  w.stop()
})

test('a run still going is looked at every 10 s, for about 3 minutes, then given up (bounded count)', async (t) => {
  t.after(() => mock.timers.reset())
  const { w, calls } = setup(() => ({ schedules: [sched('1', { lastRunAt: new Date(T0 + 60_000).toISOString(), lastRunStatus: 'running' })], unread: [] }))
  w.ingest([sched('1')])
  await advance(60_000 + FIRST_CHECK_MS + 10 * 60_000)
  assert.equal(calls[1]! - calls[0]!, REPEAT_MS)
  assert.ok(calls.length <= Math.ceil(WINDOW_MS / REPEAT_MS) + 1, `bounded: ${calls.length}`)
  const n = calls.length
  await advance(10 * 60_000)
  assert.equal(calls.length, n, 'given up: no more requests')
  w.stop()
})

test('a run that ends at the third look stops there, and reports it ended once', async (t) => {
  t.after(() => mock.timers.reset())
  let n = 0
  const { w, calls, ticks } = setup(() => {
    n++
    return { schedules: [sched('1', { nextRunAt: new Date(T0 + 86_400_000).toISOString(), lastRunAt: new Date(T0 + 60_000).toISOString(), lastRunStatus: n < 3 ? 'running' : 'succeeded' })], unread: [] }
  })
  w.ingest([sched('1')])
  await advance(60_000 + FIRST_CHECK_MS + 5 * 60_000)
  assert.equal(calls.length, 3)
  assert.deepEqual(ticks.map((x) => x.ended), [[], [], ['1']])
  w.stop()
})

test('hidden tab: no request while hidden; on becoming visible one catch-up read', async (t) => {
  t.after(() => mock.timers.reset())
  const { w, calls, setHidden } = setup(() => ({ schedules: [sched('1', { nextRunAt: new Date(T0 + 86_400_000).toISOString(), lastRunAt: new Date(T0 + 60_000).toISOString(), lastRunStatus: 'succeeded' })], unread: ['s1'] }))
  w.ingest([sched('1')])
  setHidden(true)
  w.visibilityChanged()
  await advance(10 * 60_000)
  assert.equal(calls.length, 0, 'paused while hidden')
  setHidden(false)
  w.visibilityChanged()
  await flush()
  assert.equal(calls.length, 1, 'caught up on visibilitychange')
  await advance(5 * 60_000)
  assert.equal(calls.length, 1)
  w.stop()
})

test('becoming visible with nothing due costs nothing', async (t) => {
  t.after(() => mock.timers.reset())
  const { w, calls, setHidden } = setup()
  w.ingest([sched('1', { nextRunAt: new Date(T0 + 3600_000).toISOString() })])
  setHidden(true)
  w.visibilityChanged()
  setHidden(false)
  w.visibilityChanged()
  await advance(60_000)
  assert.equal(calls.length, 0)
  w.stop()
})

test('request budget: ten schedules due at the same minute are one read per look, not ten', async (t) => {
  t.after(() => mock.timers.reset())
  const all = Array.from({ length: 10 }, (_, i) => sched(String(i)))
  const { w, calls } = setup(() => ({ schedules: all.map((s) => ({ ...(s as object), nextRunAt: new Date(T0 + 86_400_000).toISOString(), lastRunAt: new Date(T0 + 60_000).toISOString(), lastRunStatus: 'succeeded' })), unread: [] }))
  w.ingest(all)
  await advance(60_000 + FIRST_CHECK_MS + 60_000)
  assert.equal(calls.length, 1)
  w.stop()
})

test('stop(): nothing fires afterwards', async (t) => {
  t.after(() => mock.timers.reset())
  const { w, calls } = setup()
  w.ingest([sched('1')])
  w.stop()
  await advance(10 * 60_000)
  assert.equal(calls.length, 0)
})
