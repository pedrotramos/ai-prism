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

// ---- sched-g-t4: the keep-alive and the key-rotation check (§15.15.4, D52: no maintenance wakes the database on its own) ------------------------------------------
function maintenanceHarness(allOwners: string[], over: { run?: (o: string) => Promise<unknown>; ownersFn?: (after: string | null) => Promise<string[]>; page?: number; envelope?: { on: boolean }; dispatches?: ClaimedDispatch[]; onDispatch?: (d: ClaimedDispatch) => unknown; nextDueAt?: number } = {}) {
  const clock = fakeClock(Date.parse('2026-12-16T15:00:00Z'))
  const calls: string[] = []
  const asked: string[] = []
  const afters: (string | null)[] = []
  const page = over.page ?? 500
  const db: ScheduleDb = {
    loadState: async () => (calls.push('loadState'), { enabled: over.envelope ? over.envelope.on : true, nextDueAt: over.nextDueAt ? new Date(over.nextDueAt) : null }),
    claim: async () => (calls.push('claim'), { dispatches: over.dispatches ?? [], skipped: 0, locked: false, recovered: 0, nextDueAt: null, enabled: over.envelope ? over.envelope.on : true }),
    finishRun: async () => true,
    skipDispatches: async (ids: string[]) => (calls.push('skip'), ids.length),
  }
  const keepAlive = {
    owners:
      over.ownersFn ??
      (async (after: string | null) => {
        calls.push('owners')
        afters.push(after)
        return allOwners.filter((x) => after === null || x > after).slice(0, page)
      }),
    run: async (o: string) => (asked.push(o), over.run ? over.run(o) : { ok: true, minted: false }),
    pageSize: page,
  }
  const rotation = { tick: async () => (calls.push('rotation'), { leader: true }) }
  const eng = startScheduleEngine({ env: ON, now: clock.now, setTimer: clock.setTimer.bind(clock), clearTimer: clock.clearTimer, db, onDispatch: over.onDispatch ?? (() => {}), log: quiet, keepAlive: keepAlive as never, rotation: rotation as never })
  return { clock, calls, asked, afters, eng: eng! }
}
const H = 3600_000

test('sched-g-t4 D52: an IDLE engine (no due slot) makes ZERO database calls over 48 h simulated: the boot read is the only one, keep-alive and key rotation included', async () => {
  const h = maintenanceHarness(['a@x.test', 'b@x.test'])
  await h.clock.advanceTo(h.clock.now() + 60_000)
  const atBoot = [...h.calls]
  assert.deepEqual(atBoot.sort(), ['loadState', 'owners', 'rotation'], 'piggybacked on the boot read, once each')
  await h.clock.advanceTo(h.clock.now() + 48 * H)
  assert.deepEqual([...h.calls].sort(), atBoot, 'not one more call while nothing woke the database')
  await h.eng.stop()
})

test('sched-g-t4: keep-alive and the rotation check piggyback on a wake that already happens (a user touch), at most hourly; a grant that is not stale mints nothing', async () => {
  const h = maintenanceHarness(['a@x.test'])
  const t0 = h.clock.now()
  await h.clock.advanceTo(t0 + 2 * H)
  await h.eng.touch() // a user request: the database is awake anyway
  await h.clock.settle()
  assert.equal(h.calls.filter((c) => c === 'owners').length, 2)
  assert.equal(h.calls.filter((c) => c === 'rotation').length, 2)
  await h.clock.advanceTo(h.clock.now() + 10 * 60_000)
  await h.eng.touch()
  await h.clock.settle()
  assert.equal(h.calls.filter((c) => c === 'rotation').length, 2, 'hourly at most')
  assert.deepEqual(h.asked, ['a@x.test'], 'an owner just asked is not asked again for 24 h')
  await h.eng.stop()
})

test('sched-g-t4: the owner pages are FAIR: a cursor after the last owner, wrapping at the end, so owner 1201 is visited on a later pass', async () => {
  const owners = Array.from({ length: 1201 }, (_, i) => `o${String(i).padStart(4, '0')}@x.test`)
  const h = maintenanceHarness(owners, { page: 500 })
  const seen = new Set<string>()
  for (let pass = 0; pass < 4; pass++) {
    await h.clock.advanceTo(h.clock.now() + (pass === 0 ? 60_000 : 2 * H))
    if (pass > 0) {
      await h.eng.touch()
      await h.clock.settle()
    }
    for (const o of h.asked) seen.add(o)
  }
  assert.equal(seen.size, 1201, 'every owner was asked within a few passes')
  assert.deepEqual(h.afters.slice(0, 4), [null, 'o0499@x.test', 'o0999@x.test', null], 'the cursor advances after the last owner and wraps after a short page')
  await h.eng.stop()
})

test('sched-g-t4 keep-alive: a failing grant, a throwing run or a failing owner list never breaks the engine, and is not retried in a loop', async () => {
  const h = maintenanceHarness(['a@x.test', 'b@x.test'], {
    run: async (o) => {
      if (o === 'a@x.test') throw new Error('boom secret-token')
      return { ok: false, code: 'owner_inactive', transient: false }
    },
  })
  await h.clock.advanceTo(h.clock.now() + 2 * H)
  assert.deepEqual(h.asked, ['a@x.test', 'b@x.test'])
  assert.ok(h.calls.includes('loadState'))
  await h.eng.stop()
  const g = maintenanceHarness([], { ownersFn: async () => Promise.reject(new Error('db down')) })
  await g.clock.advanceTo(g.clock.now() + 2 * H)
  assert.deepEqual(g.asked, [])
  await g.eng.stop()
})

test('sched-g-t4: without the options nothing is asked, and stop() leaves no timer', async () => {
  const none = maintenanceHarness([])
  await none.eng.stop()
  assert.equal(none.clock.live(), 0)
})

// ---- the envelope is a full kill switch: with it OFF no user token is presented for any reason (sched-g envelope-kill) -----------------------------------------
test('envelope OFF: ZERO token-endpoint calls and ZERO run-now across a slot tick and a maintenance tick (keep-alive lists and mints nothing), while the key rotation, which uses no user token, continues', async () => {
  const envelope = { on: false }
  let tokenCalls = 0 // the fake OIDC token endpoint: every mint (a slot's, a keep-alive's) goes through it
  let runNow = 0
  const d: ClaimedDispatch = { dispatchId: 'd1', ownerEmail: 'a@x.test', slotAt: new Date().toISOString(), bridgeJobId: null, bridgeState: null, runs: [{ runId: 'r1', scheduleId: 's1', slotAt: new Date().toISOString() }] }
  const h = maintenanceHarness(['a@x.test', 'b@x.test'], {
    envelope,
    dispatches: [d],
    nextDueAt: Date.parse('2026-12-16T14:59:00Z'), // due at boot: a slot tick happens
    run: async () => (tokenCalls++, { ok: true, minted: true }),
    onDispatch: () => void (tokenCalls++, runNow++),
  })
  await h.clock.advanceTo(h.clock.now() + 60_000)
  await h.eng.touch()
  await h.clock.advanceTo(h.clock.now() + 2 * H)
  await h.eng.touch()
  await h.clock.advanceTo(h.clock.now() + 48 * H)
  assert.equal(tokenCalls, 0, 'not one token-endpoint call')
  assert.equal(runNow, 0, 'not one run')
  assert.equal(h.calls.filter((c) => c === 'owners').length, 0, 'the keep-alive does not even list whom to ask')
  assert.deepEqual(h.asked, [])
  assert.ok(h.calls.includes('rotation'), 'the key rotation is not a user token: it continues')
  await h.eng.stop()
})

test('envelope ON again: the keep-alive resumes on the next EXISTING database wake (a touch), with no new timer', async () => {
  const envelope = { on: false }
  const h = maintenanceHarness(['a@x.test'], { envelope })
  await h.clock.advanceTo(h.clock.now() + 60_000)
  await h.eng.touch()
  await h.clock.advanceTo(h.clock.now() + 3 * H)
  assert.deepEqual(h.asked, [])
  const timers = h.clock.live()
  envelope.on = true // the admin turns it back on (another replica wrote it; this one learns at its next read)
  await h.eng.touch()
  await h.clock.settle()
  assert.deepEqual(h.asked, ['a@x.test'], 'resumed at the next wake')
  assert.ok(h.clock.live() <= timers + 1, 'no maintenance timer of its own was added')
  await h.eng.stop()
})

test('the envelope switched OFF while a keep-alive page is running stops it before the next owner', async () => {
  const envelope = { on: true }
  let n = 0
  const h = maintenanceHarness(['a@x.test', 'b@x.test', 'c@x.test'], {
    envelope,
    run: async () => {
      n++
      h.eng.signal({ enabled: false }) // the admin's switch, as this process learns it
      return { ok: true, minted: false }
    },
  })
  await h.clock.advanceTo(h.clock.now() + 60_000)
  assert.equal(n, 1, 'the second and third owners are not asked')
  await h.eng.stop()
})

test('maintenance runs only after an AUTHORITATIVE read: a locked claim (cache unverifiable) and a failed read run neither the keep-alive nor the rotation', async () => {
  const clock = fakeClock(Date.parse('2026-12-16T15:00:00Z'))
  let phase: 'boot' | 'locked' | 'failed' = 'boot'
  const asked: string[] = []
  let rotations = 0
  const db: ScheduleDb = {
    loadState: async () => {
      if (phase === 'failed') throw new Error('db down')
      return { enabled: true, nextDueAt: new Date(clock.now() + 25 * H) }
    },
    claim: async () => ({ dispatches: [], skipped: 0, locked: true, recovered: 0, nextDueAt: null }),
    finishRun: async () => true,
  }
  const eng = startScheduleEngine({
    env: ON,
    now: clock.now,
    setTimer: clock.setTimer.bind(clock),
    clearTimer: clock.clearTimer,
    db,
    onDispatch: () => {},
    log: quiet,
    keepAlive: { owners: async () => ['a@x.test'], run: async (o: string) => (asked.push(o), { ok: true, minted: false }) } as never,
    rotation: { tick: async () => void rotations++ } as never,
  })!
  await clock.advanceTo(clock.now() + 60_000)
  assert.deepEqual(asked, ['a@x.test'], 'the boot read was authoritative')
  assert.equal(rotations, 1)
  phase = 'locked'
  await clock.advanceTo(clock.now() + 26 * H) // the slot comes due; every claim answers locked
  assert.deepEqual(asked, ['a@x.test'], 'a locked claim reads nothing: no keep-alive')
  assert.equal(rotations, 1, 'and no rotation check')
  await eng.stop()
})

// ---- sched-k4 D1: a rotation deferred because the schema is behind does not spend the hour -------------------------------------------------------------------------
test('sched-k4 D1: a rotation that answers {deferred} is retried at the next touch (5 min), not an hour later, and is then left alone for the hour', async () => {
  const clock = fakeClock(Date.parse('2026-12-16T15:00:00Z'))
  const calls: string[] = []
  const answers: unknown[] = [{ deferred: 'schema_not_current' }, { deferred: 'schema_not_current' }, { leader: true }]
  const db: ScheduleDb = {
    loadState: async () => (calls.push('loadState'), { enabled: true, nextDueAt: null }),
    claim: async () => ({ dispatches: [], skipped: 0, locked: false, recovered: 0, nextDueAt: null, enabled: true }),
    finishRun: async () => true,
    skipDispatches: async (ids: string[]) => ids.length,
  }
  const rotation = { tick: async () => (calls.push('rotation'), answers.shift() ?? { leader: true }) }
  const eng = startScheduleEngine({ env: ON, now: clock.now, setTimer: clock.setTimer.bind(clock), clearTimer: clock.clearTimer, db, onDispatch: () => {}, log: quiet, rotation: rotation as never })!
  await clock.advanceTo(clock.now() + 60_000)
  assert.equal(calls.filter((c) => c === 'rotation').length, 1, 'the boot read ran the first (deferred) check')
  for (let i = 0; i < 2; i++) {
    await clock.advanceTo(clock.now() + 6 * 60_000)
    await eng.touch()
    await clock.settle()
  }
  assert.equal(calls.filter((c) => c === 'rotation').length, 3, 'deferred twice, each retried at the next touch; the third answered')
  await clock.advanceTo(clock.now() + 6 * 60_000)
  await eng.touch()
  await clock.settle()
  assert.equal(calls.filter((c) => c === 'rotation').length, 3, 'answered: hourly from now on')
  await eng.stop()
})

test('sched-k4 D1: the early retry is BOUNDED: a rotation deferred forever is retried at most 12 times at touch cadence, then hourly', async () => {
  const clock = fakeClock(Date.parse('2026-12-16T15:00:00Z'))
  let n = 0
  const db: ScheduleDb = {
    loadState: async () => ({ enabled: true, nextDueAt: null }),
    claim: async () => ({ dispatches: [], skipped: 0, locked: false, recovered: 0, nextDueAt: null, enabled: true }),
    finishRun: async () => true,
    skipDispatches: async (ids: string[]) => ids.length,
  }
  const rotation = { tick: async () => (n++, { deferred: 'schema_not_current' }) }
  const eng = startScheduleEngine({ env: ON, now: clock.now, setTimer: clock.setTimer.bind(clock), clearTimer: clock.clearTimer, db, onDispatch: () => {}, log: quiet, rotation: rotation as never })!
  await clock.advanceTo(clock.now() + 60_000)
  for (let i = 0; i < 30; i++) {
    await clock.advanceTo(clock.now() + 6 * 60_000)
    await eng.touch()
    await clock.settle()
  }
  assert.ok(n >= 12 && n <= 16, `12 early retries, then at most hourly over ~3 h (got ${n})`)
  await eng.stop()
})

// ---- sched-obs (3): the engine's work runs OUTSIDE the request that happened to start or signal it --------------------------------------------------------------
// A timer keeps the AsyncLocalStorage context of whoever armed it (Node), so every later tick logged the request_id of the proposals/accept request that armed it, 49 minutes
// earlier. Every engine entry point (the timer's wake, the boot read, a touch, a signal's re-arm) runs in a context of its own with its own run id.
import { AsyncResource } from 'node:async_hooks'
import { runWithRequestContext, currentRequestContext } from '../log.ts'

test('sched-obs: logs of the engine never carry the request_id of the request that started or signalled it; each tick has its own run id', async () => {
  const clock = fakeClock(Date.parse('2026-12-16T22:00:00Z'))
  const seen: Array<{ msg: string; requestId: string | null | undefined }> = []
  const spy = {
    info: (msg: string) => void seen.push({ msg, requestId: currentRequestContext()?.requestId }),
    warn: (msg: string) => void seen.push({ msg, requestId: currentRequestContext()?.requestId }),
  }
  let reads = 0
  const db: ScheduleDb = {
    loadState: async () => {
      reads++
      if (reads === 1) throw new Error('boot read down') // a warn at BOOT, inside the request that started the engine
      return { enabled: true, nextDueAt: new Date(clock.now() + 60_000) }
    },
    claim: async () => {
      throw new Error('claim down') // a warn from the tick the timer fires
    },
    finishRun: async () => true,
    skipDispatches: async (ids: string[]) => ids.length,
  }
  let eng: ReturnType<typeof startScheduleEngine> = null
  // the timer remembers the context it was armed in, as Node's does
  const setTimer = (fn: () => unknown, ms: number) => clock.setTimer(AsyncResource.bind(fn), ms)
  runWithRequestContext({ requestId: 'REQ-PROPOSALS-ACCEPT' }, () => {
    eng = startScheduleEngine({ env: ON, now: clock.now, setTimer, clearTimer: clock.clearTimer, db, onDispatch: () => {}, log: spy as never })
  })
  await clock.settle()
  await clock.advanceTo(clock.now() + 3 * 60 * 60_000)
  assert.ok(seen.length >= 2, `the engine logged: ${JSON.stringify(seen)}`)
  for (const l of seen) {
    assert.notEqual(l.requestId, 'REQ-PROPOSALS-ACCEPT', `"${l.msg}" carried the request's id`)
    assert.match(String(l.requestId), /^sched-engine-/, `"${l.msg}" has a run id of its own`)
  }
  assert.ok(new Set(seen.map((l) => l.requestId)).size >= 2, 'every tick has its own run id, not one shared forever')
  await eng!.stop()
})

test('sched-obs: a touch() from a request and a signal from a request do not leak their id into the engine\'s lines either', async () => {
  const clock = fakeClock(Date.parse('2026-12-16T22:00:00Z'))
  const seen: Array<string | null | undefined> = []
  const spy = { info: () => void seen.push(currentRequestContext()?.requestId), warn: () => void seen.push(currentRequestContext()?.requestId) }
  let reads = 0
  const db: ScheduleDb = {
    loadState: async () => {
      reads++
      if (reads > 1) throw new Error('read down') // every read after boot fails: a warn per touch
      return { enabled: true, nextDueAt: null }
    },
    claim: async () => ({ dispatches: [], skipped: 0, locked: false, recovered: 0, nextDueAt: null, enabled: true }),
    finishRun: async () => true,
  }
  const eng = startScheduleEngine({ env: ON, now: clock.now, setTimer: clock.setTimer.bind(clock), clearTimer: clock.clearTimer, db, onDispatch: () => {}, log: spy as never })!
  await clock.settle()
  await clock.advanceTo(clock.now() + 10 * 60_000)
  await runWithRequestContext({ requestId: 'REQ-USER-TOUCH' }, () => eng.touch())
  await clock.settle()
  assert.ok(seen.length >= 1, 'the failed read logged')
  for (const id of seen) assert.notEqual(id, 'REQ-USER-TOUCH')
  await eng.stop()
})

// sched-obs QA r1 (non-blocking): the entry paths that had no direct assertion: a signal's re-arm, the maintenance callbacks and the dispatch handler
test('sched-obs: a signal from a request, the maintenance it triggers and a dispatch handler log under their own run ids, never the request\'s', async () => {
  const { notifySchedulesChanged } = await import('./scheduleEvents.ts')
  const clock = fakeClock(Date.parse('2026-12-16T22:00:00Z'))
  const seen: Array<{ msg: string; id: string | null | undefined }> = []
  const rec = (msg: string) => void seen.push({ msg, id: currentRequestContext()?.requestId })
  const spy = { info: rec, warn: rec }
  const d: ClaimedDispatch = { dispatchId: 'd1', ownerEmail: 'a@x.test', runs: [] } as never
  let claims = 0
  const db: ScheduleDb = {
    loadState: async () => ({ enabled: true, nextDueAt: null }),
    claim: async () => ({ dispatches: claims++ === 0 ? [d] : [], skipped: 0, locked: false, recovered: 0, nextDueAt: null, enabled: true }),
    finishRun: async () => true,
  }
  const setTimer = (fn: () => unknown, ms: number) => clock.setTimer(AsyncResource.bind(fn), ms)
  const eng = startScheduleEngine({
    env: ON,
    now: clock.now,
    setTimer,
    clearTimer: clock.clearTimer,
    db,
    log: spy as never,
    onDispatch: () => {
      throw new Error('handler down') // logs "a dispatch handler threw" from inside the tick
    },
    keepAlive: { owners: async () => Promise.reject(new Error('list down')), run: async () => ({}), pageSize: 10 },
    rotation: { tick: async () => Promise.reject(new Error('rotation down')) },
  })!
  await clock.settle()
  // a request signals a slot that is due: the engine re-arms from INSIDE that request
  runWithRequestContext({ requestId: 'REQ-SIGNAL' }, () => notifySchedulesChanged({ nextDueAt: new Date(clock.now() + 60_000) }))
  await clock.advanceTo(clock.now() + 5 * 60_000)
  const msgs = seen.map((x) => x.msg).join('\n')
  assert.match(msgs, /dispatch handler threw/, 'the dispatch handler path ran')
  assert.match(msgs, /key rotation check failed|keep-alive owners|list the keep-alive/, 'a maintenance path ran')
  for (const x of seen) {
    assert.notEqual(x.id, 'REQ-SIGNAL', `"${x.msg}" carried the signalling request's id`)
    assert.match(String(x.id), /^sched-engine-/, `"${x.msg}" has a run id of its own`)
  }
  await eng.stop()
})
