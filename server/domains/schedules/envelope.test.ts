import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { startScheduleEngine } from './engine.ts'
import type { ScheduleDb, ClaimedDispatch } from './engine.ts'
import { schedulesEnvelopeEnabled } from './envelope.ts'
import { notifySchedulesChanged } from './scheduleEvents.ts'

// The admin envelope switch and the scheduler (sched-t7, design-schedules-jobs.md §5.5, §14.3 T7 acceptance 3), with every database call injected and a fake clock.
//
//   AC3 envelope off => 0 dispatches (run-now) and 0 database reads at slots, counted through SchedulerDb-style fakes
//   + schedulesEnvelopeEnabled(): what T4's `capability` function calls, answered from the engine's cache with no database read
//   node --test server/domains/schedules/envelope.test.ts

const quiet = { info() {}, warn() {}, error() {}, debug() {} }

function clockAndDb(enabled: boolean) {
  let t = Date.parse('2026-12-01T00:00:00Z')
  const timers: { at: number; fn: () => unknown; cleared: boolean }[] = []
  const calls: string[] = []
  const due = () => t + 3600_000
  const db: ScheduleDb = {
    async loadState() {
      calls.push('loadState')
      return { enabled, nextDueAt: new Date(due()) }
    },
    async claim() {
      calls.push('claim')
      return { dispatches: [{ dispatchId: 'd1', ownerEmail: 'a@test.invalid', slotAt: new Date(t).toISOString(), runs: [{ runId: 'r1', scheduleId: '1', slotAt: new Date(t).toISOString() }] }], skipped: 0, locked: false, recovered: 0, nextDueAt: new Date(t + 3600_000) }
    },
    async finishRun() {
      calls.push('finishRun')
      return true
    },
  }
  const settle = async () => {
    for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r))
  }
  return {
    calls,
    db,
    now: () => t,
    setTimer: (fn: () => unknown, ms: number) => {
      const h = { at: t + ms, fn, cleared: false, unref() { return h } }
      timers.push(h)
      return h
    },
    clearTimer: (h: unknown) => {
      ;(h as { cleared: boolean }).cleared = true
    },
    async advance(ms: number) {
      await settle()
      const end = t + ms
      for (;;) {
        const next = timers.filter((x) => !x.cleared).sort((a, b) => a.at - b.at)[0]
        if (!next || next.at > end) break
        timers.splice(timers.indexOf(next), 1)
        t = Math.max(t, next.at)
        await next.fn()
        await settle()
      }
      t = end
    },
  }
}

function start(c: ReturnType<typeof clockAndDb>) {
  const dispatched: ClaimedDispatch[] = []
  const e = startScheduleEngine({ env: { SCHEDULES_ENABLED: '1' }, now: c.now, setTimer: c.setTimer, clearTimer: c.clearTimer, log: quiet, db: c.db, onDispatch: (d) => void dispatched.push(d) })!
  return { e, dispatched }
}

test('AC3 envelope off: a week of slots costs ONE boot read, 0 claims and 0 dispatches (no run-now)', async () => {
  const c = clockAndDb(false)
  const { e, dispatched } = start(c)
  await c.advance(7 * 24 * 3600_000)
  assert.deepEqual(c.calls, ['loadState'])
  assert.equal(dispatched.length, 0)
  await e.stop()
})

test('AC3 switching the envelope off in this process stops the very next slot: no claim, no dispatch', async () => {
  const c = clockAndDb(true)
  const { e, dispatched } = start(c)
  await c.advance(10 * 60_000)
  e.signal({ enabled: false })
  await c.advance(3 * 24 * 3600_000)
  assert.equal(c.calls.filter((x) => x === 'claim').length, 0)
  assert.equal(dispatched.length, 0)
  assert.equal(c.calls.length, 1, 'the boot read and nothing else')
  await e.stop()
})

test('AC3 an off signal during an in-flight claim prevents that claim from dispatching', async () => {
  const c = clockAndDb(true)
  let resolveClaim!: (result: Awaited<ReturnType<ScheduleDb['claim']>>) => void
  const pending = new Promise<Awaited<ReturnType<ScheduleDb['claim']>>>((resolve) => (resolveClaim = resolve))
  c.db.claim = async () => {
    c.calls.push('claim')
    return pending
  }
  const released: string[][] = []
  c.db.skipDispatches = async (ids) => {
    c.calls.push('skip')
    released.push(ids)
    return ids.length
  }
  const { e, dispatched } = start(c)
  try {
    await c.advance(3600_000)
    assert.deepEqual(c.calls, ['loadState', 'claim'])
    e.signal({ enabled: false })
    const slotAt = new Date(c.now()).toISOString()
    resolveClaim({
      dispatches: [{ dispatchId: 'd1', ownerEmail: 'a@test.invalid', slotAt, runs: [{ runId: 'r1', scheduleId: '1', slotAt }] }],
      skipped: 0,
      locked: false,
      recovered: 0,
      nextDueAt: new Date(c.now() + 3600_000),
    })
    await c.advance(0)
    assert.equal(dispatched.length, 0)
    assert.deepEqual(released, [['d1']], 'the claimed rows are released (skipped), not left for the watchdog to fail')
  } finally {
    await e.stop()
  }
})

test('schedulesEnvelopeEnabled(): false with no engine, then the cache (boot read, then signals), with no database read of its own', async () => {
  assert.equal(schedulesEnvelopeEnabled(), false, 'no engine: the feature is off')
  const c = clockAndDb(true)
  const { e } = start(c)
  await c.advance(1000)
  assert.equal(schedulesEnvelopeEnabled(), true)
  notifySchedulesChanged({ enabled: false })
  assert.equal(schedulesEnvelopeEnabled(), false)
  notifySchedulesChanged({ enabled: true })
  assert.equal(schedulesEnvelopeEnabled(), true)
  assert.equal(c.calls.length, 1, 'asking costs no read')
  await e.stop()
  assert.equal(schedulesEnvelopeEnabled(), false, 'a stopped engine answers off')
})

describe("envelopeOff.qa", () => {
  test('envelope off never asks keep-alive to mint', async () => {
    let mintCalls = 0
    let releaseBoot!: () => void
    const bootArmed = new Promise<void>((resolve) => {
      releaseBoot = resolve
    })
    const engine = startScheduleEngine({
      env: { SCHEDULES_ENABLED: '1' },
      now: () => Date.parse('2026-12-16T00:00:00Z'),
      setTimer: () => {
        releaseBoot()
        return { unref() {} }
      },
      clearTimer: () => {},
      db: {
        loadState: async () => ({ enabled: false, nextDueAt: null }),
        claim: async () => ({ dispatches: [], skipped: 0, locked: false, recovered: 0, nextDueAt: null, enabled: false }),
        finishRun: async () => true,
      },
      onDispatch: () => {},
      claimGate: () => true,
      keepAlive: {
        owners: async () => ['owner@example.test'],
        run: async () => {
          mintCalls++
          return { ok: true, minted: true }
        },
      },
    })

    assert.ok(engine)
    await bootArmed
    await engine!.stop()
    assert.equal(mintCalls, 0)
  })
})
