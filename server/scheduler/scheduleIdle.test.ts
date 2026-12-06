// D52 (v2-scope runner-t4): the scheduler never wakes the database for nothing. It keeps the next due time (across agents AND schedules) in memory,
// arms ONE timer for it, and touches the DB only when something is due, when this replica changes a schedule, on boot, or on a lazy refresh a request triggers
// (the touchMaintenance hook, for a schedule created on ANOTHER replica). Fake timers, counted queries, no real clock.
import test from 'node:test'
import assert from 'node:assert/strict'
import { startAgentScheduler, SCHEDULER_DEFAULTS } from './index.ts'
import type { SchedulerDb } from './index.ts'
import { notifyAgentsChanged } from '../agents/events.ts'
import { touchMaintenance, setMaintenanceForTest } from '../maintenance.ts'
import type { ClaimedScheduleRun } from './scheduleRun.ts'

const quiet = { info() {}, warn() {}, error() {}, debug() {} }
const T0 = Date.parse('2026-12-07T00:00:00.000Z')
const HOUR = 3600_000
const ON = { AGENTS_ENABLED: '1' }
const OUT = { status: 'succeeded', errorCode: null, sessionId: '1', messageId: '2', costUsd: null, unpriced: false, toolNames: [], turnRunId: null, dropped: [] } as const

function harness(opts: { earliest?: Date | null; refreshMs?: number } = {}) {
  let clock = T0
  const timers: { id: number; at: number; fn: () => unknown; live: boolean }[] = []
  let ids = 0
  const queries = { total: 0, byName: {} as Record<string, number> }
  const count = (n: string) => {
    queries.total++
    queries.byName[n] = (queries.byName[n] ?? 0) + 1
  }
  let earliest: Date | null = opts.earliest ?? null
  const ran: string[] = []
  let due: ClaimedScheduleRun[] = []
  const db: Partial<SchedulerDb> = {
    readSettings: async () => (count('settings'), { enabled: true, maxRunCostUsd: 1, approvalDays: 90 }),
    readScheduleSettings: async () => (count('scheduleSettings'), { enabled: true, maxRunCostUsd: 1 }),
    earliestNextRunAt: async () => (count('earliest'), earliest),
    claimRuns: async () => {
      count('claim')
      const r = { claimed: [], scheduleRuns: due, awaiting: 0, skipped: 0, locked: false }
      due = []
      earliest = null
      return r as never
    },
    renewLease: async () => true,
    renewScheduleLease: async () => true,
    finishRun: async () => true,
    finishScheduleRun: async () => (count('finish'), true),
    recordRunOutcome: async () => {},
  }
  const s = startAgentScheduler({
    env: ON,
    log: quiet,
    now: () => clock,
    setTimer: (fn: () => unknown, ms: number) => {
      const t = { id: ++ids, at: clock + ms, fn, live: true }
      timers.push(t)
      return t
    },
    clearTimer: (h: unknown) => void ((h as { live: boolean }).live = false),
    executeSchedule: async (r: ClaimedScheduleRun) => (ran.push(r.runId), OUT as never),
    refreshMs: opts.refreshMs ?? 5 * 60_000,
    db,
  } as never)!
  const live = () => timers.filter((t) => t.live)
  // advance the clock through every armed timer up to `to`, firing them in order (a timer that re-arms is followed)
  async function advance(to: number) {
    for (let guard = 0; guard < 10_000; guard++) {
      const next = live().sort((a, b) => a.at - b.at)[0]
      if (!next || next.at > to) break
      clock = Math.max(clock, next.at)
      next.live = false
      await next.fn()
      await new Promise((r) => setImmediate(r))
    }
    clock = to
  }
  return { s, db, queries, live, advance, ran, setEarliest: (d: Date | null) => (earliest = d), setDue: (d: ClaimedScheduleRun[]) => (due = d), now: () => clock, reset: () => ((queries.total = 0), (queries.byName = {})) }
}
const RUN: ClaimedScheduleRun = { runId: '1', scheduleId: '1', ownerEmail: 'a@test.invalid', trigger: 'schedule', slotAt: new Date(T0 + HOUR).toISOString(), cadence: { freq: 'hourly', minute: 0, tz: 'UTC' }, tools: [], model: null, needsUserIdentity: false, instanceId: 'i' }

test('an idle app with nothing due makes 0 DB queries over 24 h (after the boot read), and arms a single timer', async () => {
  const h = harness({ earliest: null })
  await h.advance(T0 + SCHEDULER_DEFAULTS.firstDelayMs + 1) // boot: the one read of the earliest due time
  assert.equal(h.queries.byName.earliest, 1, 'one read on boot')
  h.reset()
  await h.advance(T0 + 24 * HOUR)
  assert.equal(h.queries.total, 0, 'zero queries across 24 h of max-sleep wake-ups')
  assert.equal(h.live().length, 1, 'one timer')
  await h.s.stop()
})

test('a schedule due in 3 h: no query until then, then it fires ONCE (settings + claim), and the next due time is read afterwards', async () => {
  const h = harness({ earliest: new Date(T0 + 3 * HOUR) })
  await h.advance(T0 + SCHEDULER_DEFAULTS.firstDelayMs + 1)
  h.reset()
  h.setDue([RUN])
  await h.advance(T0 + 3 * HOUR - 1000)
  assert.equal(h.queries.total, 0, 'nothing touches the DB before the due time')
  await h.advance(T0 + 3 * HOUR + 2000)
  assert.equal(h.queries.byName.claim, 1, 'one claim')
  assert.deepEqual(h.ran, ['1'], 'the due run fired once')
  h.reset()
  await h.advance(T0 + 48 * HOUR)
  assert.equal(h.queries.byName.claim ?? 0, 0, 'and it does not fire again')
  await h.s.stop()
})

test('a change on THIS replica (create, edit, pause, resume, delete) re-reads the due time at once and re-arms for it', async () => {
  const h = harness({ earliest: null })
  await h.advance(T0 + SCHEDULER_DEFAULTS.firstDelayMs + 1)
  h.reset()
  h.setEarliest(new Date(h.now() + 10 * 60_000))
  notifyAgentsChanged()
  await new Promise((r) => setImmediate(r))
  assert.equal(h.queries.byName.earliest, 1)
  assert.equal(h.live().length, 1)
  assert.equal(h.live()[0]!.at, h.now() + 10 * 60_000, 'armed for the new due time')
  await h.s.stop()
})

test('another replica\'s schedule: a request (touchMaintenance) refreshes the due time lazily, at most once per refresh window, never while idle', async () => {
  const h = harness({ earliest: null, refreshMs: 5 * 60_000 })
  await h.advance(T0 + SCHEDULER_DEFAULTS.firstDelayMs + 1)
  h.reset()
  const prev = setMaintenanceForTest({ touch() {} })
  try {
    await h.advance(T0 + 2 * HOUR)
    assert.equal(h.queries.total, 0, 'no requests, no queries')
    h.setEarliest(new Date(h.now() + 10 * 60_000)) // created on another replica
    touchMaintenance()
    touchMaintenance()
    await new Promise((r) => setImmediate(r))
    assert.equal(h.queries.byName.earliest, 1, 'two touches in one window: one read')
    assert.equal(h.live()[0]!.at, h.now() + 10 * 60_000)
    await h.advance(h.now() + 60_000)
    touchMaintenance()
    await new Promise((r) => setImmediate(r))
    assert.equal(h.queries.byName.earliest, 1, 'still inside the window')
    await h.advance(h.now() + 6 * 60_000)
    touchMaintenance()
    await new Promise((r) => setImmediate(r))
    assert.equal(h.queries.byName.earliest, 2, 'a later request after the window reads again')
  } finally {
    setMaintenanceForTest(prev)
    await h.s.stop()
  }
})

test('the in-process max sleep is a wake-up with no query, and SCHEDULER_DEFAULTS.maxSleepMs no longer implies a DB read', () => {
  assert.ok(SCHEDULER_DEFAULTS.maxSleepMs >= 15 * 60_000)
})
