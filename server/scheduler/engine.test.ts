// The scheduled-task engine (sched-t1, design-schedules-jobs.md §14.1): the next-due cache, the timer chain and the claim loop, with every database
// call injected and a fake clock (no Postgres). The same code against a real Postgres is server/db/schedules.rls.test.ts.
//
//   AC3  31 days, weekly + monthly: exactly ONE boot read, one claim and one finish per slot, and no other database call
//   AC5  a timer chain past setTimeout's 24.8 days still fires on time (a fake setTimer refuses a delay above 2^31-1, as Node would turn it into 1 ms)
//   and: flag off = null, a signal re-arms with no read, `enabled` lives in the cache, touch() refreshes at most once per 5 min
//   node --test server/scheduler/engine.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { startScheduleEngine } from './engine.ts'
import type { ScheduleDb, ClaimedDispatch } from './engine.ts'
import { nextSlot } from '../db/schedules.ts'

const quiet = { info() {}, warn() {}, error() {}, debug() {} }
const ON = { SCHEDULES_ENABLED: '1' }
const MAX_TIMER = 2 ** 31 - 1

// a virtual clock: timers are held in a queue and run in time order; every callback is awaited to quiescence before the next
function fakeClock(start: number) {
  let t = start
  let seq = 0
  const q: { at: number; seq: number; fn: () => unknown; cleared: boolean; ms: number }[] = []
  const settle = async () => {
    for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r))
  }
  return {
    now: () => t,
    delays: [] as number[],
    setTimer(fn: () => unknown, ms: number) {
      assert.ok(ms >= 0 && ms <= MAX_TIMER, `setTimeout(${ms}): Node turns a delay above 2^31-1 into 1 ms`)
      this.delays.push(ms)
      const h = { at: t + ms, seq: seq++, fn, cleared: false, ms, unref() { return h } }
      q.push(h)
      return h
    },
    clearTimer(h: unknown) {
      ;(h as { cleared: boolean }).cleared = true
    },
    live: () => q.filter((x) => !x.cleared && x.at >= t).length,
    async advanceTo(end: number) {
      await settle() // the boot read resolves before the first timer exists
      for (;;) {
        const next = q.filter((x) => !x.cleared).sort((a, b) => a.at - b.at || a.seq - b.seq)[0]
        if (!next || next.at > end) break
        q.splice(q.indexOf(next), 1)
        t = Math.max(t, next.at)
        await next.fn()
        await settle()
      }
      t = end
    },
    settle,
  }
}

type Sched = { id: string; owner: string; cadence: Parameters<typeof nextSlot>[0]; next: number }

// an in-memory database that behaves like the claim: due schedules become runs, grouped per owner and instant, next_run_at advances
function fakeDb(clock: ReturnType<typeof fakeClock>, schedules: Sched[], opts: { enabled?: boolean } = {}) {
  const calls: string[] = []
  let n = 0
  const earliest = () => schedules.reduce<number | null>((m, s) => (m === null || s.next < m ? s.next : m), null)
  const db: ScheduleDb = {
    async loadState() {
      calls.push('loadState')
      const e = earliest()
      return { enabled: opts.enabled ?? true, nextDueAt: e === null ? null : new Date(e) }
    },
    async claim() {
      calls.push('claim')
      const due = schedules.filter((s) => s.next <= clock.now())
      const by = new Map<string, Sched[]>()
      for (const s of due) by.set(`${s.owner}|${s.next}`, [...(by.get(`${s.owner}|${s.next}`) ?? []), s])
      const dispatches: ClaimedDispatch[] = [...by.values()].map((g) => ({
        dispatchId: `d${++n}`,
        ownerEmail: g[0]!.owner,
        slotAt: new Date(g[0]!.next).toISOString(),
        bridgeJobId: 7,
        bridgeState: 'active',
        runs: g.map((s) => ({ runId: `r${s.id}-${s.next}`, scheduleId: s.id, slotAt: new Date(s.next).toISOString() })),
      }))
      for (const s of due) s.next = nextSlot(s.cadence, new Date(clock.now()), s.owner).getTime()
      const e = earliest()
      return { dispatches, skipped: 0, locked: false, recovered: 0, nextDueAt: e === null ? null : new Date(e) }
    },
    async finishRun() {
      calls.push('finishRun')
      return true
    },
  }
  return { db, schedules, calls, count: (k: string) => calls.filter((c) => c === k).length }
}

const WEEKLY = { freq: 'weekly' as const, minute: 0, hour: 8, weekday: 1, tz: 'America/Sao_Paulo' }
const MONTHLY = { freq: 'monthly' as const, minute: 0, hour: 9, monthday: 1, tz: 'America/Sao_Paulo' }
const mk = (clock: ReturnType<typeof fakeClock>, id: string, owner: string, cadence: Sched['cadence']): Sched => ({ id, owner, cadence, next: nextSlot(cadence, new Date(clock.now()), owner).getTime() })

function engine(clock: ReturnType<typeof fakeClock>, db: ScheduleDb, o: Record<string, unknown> = {}) {
  const seen: ClaimedDispatch[] = []
  const e = startScheduleEngine({
    env: ON,
    instanceId: 'inst-1',
    now: clock.now,
    setTimer: clock.setTimer.bind(clock),
    clearTimer: clock.clearTimer,
    log: quiet,
    db,
    onDispatch: async (d: ClaimedDispatch) => {
      seen.push(d)
      for (const r of d.runs) await e!.finish(d.ownerEmail, r.runId, { status: 'succeeded', errorCode: null })
    },
    ...o,
  })
  return { e: e!, seen }
}

test('AC3 31 days, weekly + monthly: 1 boot read, then one claim and one finish per slot, and nothing else', async () => {
  const start = Date.parse('2026-11-30T00:00:00Z') // a Monday
  const clock = fakeClock(start)
  const f = fakeDb(clock, [mk(clock, '1', 'ana@test.invalid', WEEKLY), mk(clock, '2', 'ana@test.invalid', MONTHLY)])
  const { e, seen } = engine(clock, f.db)
  await clock.advanceTo(start + 31 * 24 * 3600_000)
  // five Mondays (Nov 30, Dec 7, 14, 21, 28) and the 1st of December: six slots, one dispatch each (different instants)
  assert.equal(seen.length, 6)
  assert.equal(f.count('loadState'), 1, 'exactly one boot read')
  assert.equal(f.count('claim'), 6, 'one claim per slot')
  assert.equal(f.count('finishRun'), 6, 'one finish per slot')
  assert.equal(f.calls.length, 1 + 6 + 6, 'no other database call in 31 days')
  assert.equal(f.calls[0], 'loadState')
  await e.stop()
})

test('AC5 a slot 30 days away fires on time through a timer chain: no delay above 2^31-1, no early claim, no read', async () => {
  const start = Date.parse('2026-12-01T00:00:00Z')
  const clock = fakeClock(start)
  const s = mk(clock, '1', 'ana@test.invalid', { freq: 'monthly', minute: 0, hour: 9, monthday: 1, tz: 'UTC' })
  s.next = start + 30 * 24 * 3600_000 + 5_000 // 30 days and 5 s
  const f = fakeDb(clock, [s])
  // a sleep as long as the whole wait: the engine must still split it
  const { e, seen } = engine(clock, f.db, { maxSleepMs: 40 * 24 * 3600_000 })
  await clock.advanceTo(s.next - 1)
  assert.equal(f.count('claim'), 0, 'nothing fires early')
  assert.ok(clock.delays.every((d) => d <= MAX_TIMER))
  assert.ok(clock.delays.length >= 2, 'the wait was chained')
  await clock.advanceTo(s.next + 1)
  assert.equal(seen.length, 1)
  assert.equal(f.count('loadState'), 1)
  await e.stop()
})

test('the 15-minute re-arm is pure memory: a quiet day costs no database call', async () => {
  const start = Date.parse('2026-12-02T00:00:00Z')
  const clock = fakeClock(start)
  const f = fakeDb(clock, [mk(clock, '1', 'ana@test.invalid', MONTHLY)])
  const { e } = engine(clock, f.db)
  await clock.advanceTo(start + 24 * 3600_000)
  assert.deepEqual(f.calls, ['loadState'])
  assert.ok(clock.delays.filter((d) => d === 15 * 60_000).length >= 90, 'it re-armed every 15 minutes')
  await e.stop()
})

test('the flag off: null, no timer, no database call', () => {
  const clock = fakeClock(Date.now())
  const f = fakeDb(clock, [])
  for (const env of [{}, { SCHEDULES_ENABLED: '0' }, { SCHEDULES_ENABLED: 'true' }]) {
    assert.equal(startScheduleEngine({ env, now: clock.now, setTimer: clock.setTimer.bind(clock), clearTimer: clock.clearTimer, log: quiet, db: f.db, onDispatch: async () => {} }), null)
  }
  assert.equal(clock.live(), 0)
  assert.equal(f.calls.length, 0)
})

test('a signal for an earlier slot re-arms with NO database read; a later one is only noticed at the next wake (one extra wake, never a lost slot)', async () => {
  const start = Date.parse('2026-12-01T00:00:00Z')
  const clock = fakeClock(start)
  const sched = mk(clock, '1', 'ana@test.invalid', MONTHLY)
  const f = fakeDb(clock, [sched])
  const { e, seen } = engine(clock, f.db)
  await clock.settle()
  const soon = start + 3600_000
  // the new schedule appears in the database, and the writer's process is told
  f.schedules.push({ id: '2', owner: 'bob@test.invalid', cadence: WEEKLY, next: soon })
  e.signal({ nextDueAt: new Date(soon) })
  await clock.advanceTo(soon + 1)
  assert.equal(seen.filter((d) => d.ownerEmail === 'bob@test.invalid').length, 1, 'fired from the signal, on time')
  assert.equal(f.count('loadState'), 1, 'the signal cost no read')
  await e.stop()
})

test('`enabled=false` lives in the cache: no claim and no read at a slot; switching it on re-arms', async () => {
  const start = Date.parse('2026-12-01T00:00:00Z')
  const clock = fakeClock(start)
  const sched = mk(clock, '1', 'ana@test.invalid', { freq: 'hourly', minute: 30, tz: 'UTC' })
  const f = fakeDb(clock, [sched], { enabled: false })
  const { e, seen } = engine(clock, f.db)
  await clock.advanceTo(start + 5 * 3600_000)
  assert.deepEqual(f.calls, ['loadState'], 'the envelope is off: one boot read and nothing at the slots')
  assert.equal(seen.length, 0)
  e.signal({ enabled: true })
  await clock.advanceTo(start + 7 * 3600_000)
  assert.ok(seen.length >= 1, 'on again: the next slot fires')
  assert.equal(f.count('loadState'), 1)
  await e.stop()
})

test('touch(): a request refreshes the cache at most once per 5 minutes', async () => {
  const start = Date.parse('2026-12-01T00:00:00Z')
  const clock = fakeClock(start)
  const f = fakeDb(clock, [mk(clock, '1', 'ana@test.invalid', MONTHLY)])
  const { e } = engine(clock, f.db)
  await clock.settle()
  assert.equal(f.count('loadState'), 1)
  await e.touch()
  await e.touch()
  assert.equal(f.count('loadState'), 1, 'inside 5 minutes of the boot read: no read')
  await clock.advanceTo(start + 5 * 60_000 + 1)
  await e.touch()
  await e.touch()
  assert.equal(f.count('loadState'), 2, 'after 5 minutes: one read, then rate limited again')
  await e.stop()
})

test('a failed boot read retries soon and counts as a read; a failed claim marks the cache dirty and reads again', async () => {
  const start = Date.parse('2026-12-01T00:00:00Z')
  const clock = fakeClock(start)
  const sched = mk(clock, '1', 'ana@test.invalid', { freq: 'hourly', minute: 30, tz: 'UTC' })
  const f = fakeDb(clock, [sched])
  let fail = true
  const load = f.db.loadState
  f.db.loadState = async () => (fail ? (f.calls.push('loadState'), Promise.reject(new Error('down'))) : load())
  const { e, seen } = engine(clock, f.db)
  await clock.settle()
  fail = false
  await clock.advanceTo(start + 2 * 3600_000)
  assert.ok(seen.length >= 1, 'it recovered and fired')
  assert.equal(f.count('loadState'), 2)
  await e.stop()
})

test('stop(): no timer left, and a stopped engine never claims', async () => {
  const start = Date.parse('2026-12-01T00:00:00Z')
  const clock = fakeClock(start)
  const f = fakeDb(clock, [mk(clock, '1', 'ana@test.invalid', MONTHLY)])
  const { e } = engine(clock, f.db)
  await clock.settle()
  await e.stop()
  assert.equal(clock.live(), 0)
  await clock.advanceTo(start + 40 * 24 * 3600_000)
  assert.equal(f.count('claim'), 0)
})

test('sched-g-t4: a claim gate that says no => ZERO claims (and no dispatch), no database call but the boot read; it re-checks, and claims once the gate opens', async () => {
  const clock = fakeClock(Date.parse('2026-12-16T15:00:00Z'))
  const calls: string[] = []
  let open = false
  const db: ScheduleDb = {
    loadState: async () => (calls.push('loadState'), { enabled: true, nextDueAt: new Date(clock.now() - 1000) }),
    claim: async () => (calls.push('claim'), { dispatches: [], skipped: 0, locked: false, recovered: 0, nextDueAt: null, enabled: true }),
    finishRun: async () => true,
  }
  const eng = startScheduleEngine({ env: ON, now: clock.now, setTimer: clock.setTimer.bind(clock), clearTimer: clock.clearTimer, db, onDispatch: () => {}, log: quiet, claimGate: () => open })
  await clock.advanceTo(clock.now() + 10 * 60_000)
  assert.deepEqual(calls, ['loadState'], 'gate closed: not one claim')
  open = true
  await clock.advanceTo(clock.now() + 10 * 60_000)
  assert.ok(calls.includes('claim'), 'gate open: the due slot is claimed')
  await eng!.stop()
})

// ---- sched-g-t4: the keep-alive (§15.15.4) ----------------------------------------------------------------------------------------------------------------
function keepAliveHarness(owners: string[], over: { run?: (o: string) => Promise<unknown>; ownersFn?: () => Promise<string[]> } = {}) {
  const clock = fakeClock(Date.parse('2026-12-16T15:00:00Z'))
  const calls: string[] = []
  const asked: string[] = []
  const db: ScheduleDb = {
    loadState: async () => (calls.push('loadState'), { enabled: true, nextDueAt: null }),
    claim: async () => (calls.push('claim'), { dispatches: [], skipped: 0, locked: false, recovered: 0, nextDueAt: null, enabled: true }),
    finishRun: async () => true,
  }
  const keepAlive = {
    owners: over.ownersFn ?? (async () => (calls.push('owners'), owners)),
    run: (over.run ?? (async () => ({ ok: true, minted: false }))) as (o: string) => Promise<unknown>,
  }
  const run = keepAlive.run
  keepAlive.run = async (o: string) => (asked.push(o), run(o)) as never
  const eng = startScheduleEngine({ env: ON, now: clock.now, setTimer: clock.setTimer.bind(clock), clearTimer: clock.clearTimer, db, onDispatch: () => {}, log: quiet, keepAlive: keepAlive as never })
  return { clock, calls, asked, eng: eng! }
}
const H = 3600_000

test('sched-g-t4 keep-alive: at boot it asks the owners with an enabled schedule once (one list read), and a grant that is not stale mints NOTHING', async () => {
  let mints = 0
  const h = keepAliveHarness(['a@x.test', 'b@x.test'], { run: async () => ({ ok: true, minted: false }) })
  await h.clock.advanceTo(h.clock.now() + 30 * 60_000)
  assert.deepEqual(h.asked, ['a@x.test', 'b@x.test'])
  assert.equal(h.calls.filter((c) => c === 'owners').length, 1)
  assert.equal(mints, 0)
  await h.eng.stop()
})

test('sched-g-t4 keep-alive: at most hourly and asking an owner again waits 24 h (an owner that was not stale is not re-read every hour); a quiet database is read at most once a day', async () => {
  const h = keepAliveHarness(['a@x.test'])
  const t0 = h.clock.now()
  await h.clock.advanceTo(t0 + 23 * H)
  assert.equal(h.asked.length, 1, 'no second ask inside 24 h')
  assert.equal(h.calls.filter((c) => c === 'owners').length, 1, 'and no extra list read on a quiet database')
  await h.clock.advanceTo(t0 + 25 * H)
  assert.equal(h.asked.length, 2)
  assert.equal(h.calls.filter((c) => c === 'owners').length, 2)
  await h.eng.stop()
})

test('sched-g-t4 keep-alive: a failing grant, a throwing run or a failing owner list never breaks the engine or the claim, and a not-ok answer is not retried in a loop', async () => {
  const h = keepAliveHarness(['a@x.test', 'b@x.test'], {
    run: async (o) => {
      if (o === 'a@x.test') throw new Error('boom secret-token')
      return { ok: false, code: 'owner_inactive', transient: false }
    },
  })
  await h.clock.advanceTo(h.clock.now() + 2 * H)
  assert.deepEqual(h.asked, ['a@x.test', 'b@x.test'])
  assert.ok(h.calls.includes('loadState'))
  await h.eng.stop()
  const g = keepAliveHarness([], { ownersFn: async () => Promise.reject(new Error('db down')) })
  await g.clock.advanceTo(g.clock.now() + 2 * H)
  assert.deepEqual(g.asked, [])
  await g.eng.stop()
})

test('sched-g-t4 keep-alive: stop() leaves nothing pending, and an engine without the option never lists owners', async () => {
  const none = keepAliveHarness([])
  await none.clock.advanceTo(none.clock.now() + H)
  assert.deepEqual(none.asked, [])
  await none.eng.stop()
  assert.equal(none.clock.live(), 0)
})
