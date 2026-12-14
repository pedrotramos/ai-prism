// Pure helpers of scheduled tasks (sched-t1, design-schedules-jobs.md §14.1): the per-owner jitter, the slot instant, the batching of one owner's runs.
//   node --test server/db/schedules.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { ownerJitterMs, nextSlot, groupRuns, MAX_RUNS_PER_DISPATCH, JITTER_WINDOW_MS } from './schedules.ts'

const WEEKLY = { freq: 'weekly' as const, minute: 0, hour: 8, weekday: 1, tz: 'America/Sao_Paulo' }

test('the jitter is a function of the owner only: stable, under 90 s, whole seconds, spread over owners', () => {
  assert.equal(JITTER_WINDOW_MS, 90_000)
  assert.equal(ownerJitterMs('ana@test.invalid'), ownerJitterMs('ana@test.invalid'))
  const seen = new Set<number>()
  for (let i = 0; i < 200; i++) {
    const j = ownerJitterMs(`user${i}@test.invalid`)
    assert.ok(j >= 0 && j < 90_000 && j % 1000 === 0, String(j))
    seen.add(j)
  }
  assert.ok(seen.size > 40, `200 owners landed on only ${seen.size} different seconds`)
})

test('the owner is compared case-insensitively (the proxy header and the row may differ in case)', () => {
  assert.equal(ownerJitterMs('Ana@Test.Invalid'), ownerJitterMs('ana@test.invalid'))
})

test('two schedules of one owner on the same cron minute get the SAME slot instant; two owners get different ones', () => {
  const after = new Date('2026-12-01T00:00:00Z')
  const a1 = nextSlot(WEEKLY, after, 'ana@test.invalid')
  const a2 = nextSlot({ ...WEEKLY }, after, 'ana@test.invalid')
  assert.equal(a1.getTime(), a2.getTime())
  const cron = Date.parse('2026-12-07T11:00:00Z') // Monday 08:00 -03:00
  assert.equal(a1.getTime(), cron + ownerJitterMs('ana@test.invalid'))
  const owners = new Set(Array.from({ length: 30 }, (_, i) => nextSlot(WEEKLY, after, `o${i}@test.invalid`).getTime()))
  assert.ok(owners.size > 5, 'owners are spread over the 90 s window')
})

test('nextSlot is strictly after `after` even when `after` is the slot itself (no double fire)', () => {
  const s = nextSlot(WEEKLY, new Date('2026-12-01T00:00:00Z'), 'ana@test.invalid')
  const n = nextSlot(WEEKLY, s, 'ana@test.invalid')
  assert.equal(n.getTime() - s.getTime(), 7 * 24 * 3600_000)
})

test('groupRuns: one dispatch per owner per instant, at most 5 runs each, in a stable order', () => {
  const t = (s: string) => Date.parse(s)
  const runs = [
    ...Array.from({ length: 7 }, (_, i) => ({ id: `a${i}`, owner: 'ana', slot: t('2026-12-07T11:00:30Z') })),
    { id: 'b0', owner: 'bob', slot: t('2026-12-07T11:00:30Z') },
    { id: 'a-late', owner: 'ana', slot: t('2026-12-07T11:30:00Z') },
  ]
  const groups = groupRuns(runs, (r) => r.owner, (r) => r.slot)
  assert.equal(MAX_RUNS_PER_DISPATCH, 5)
  assert.deepEqual(groups.map((g) => [g.owner, g.slot, g.runs.length]), [
    ['ana', t('2026-12-07T11:00:30Z'), 5],
    ['ana', t('2026-12-07T11:00:30Z'), 2],
    ['ana', t('2026-12-07T11:30:00Z'), 1],
    ['bob', t('2026-12-07T11:00:30Z'), 1],
  ])
})
