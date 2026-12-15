// isSchedulesDegraded (sched-t3, design-schedules-jobs.md 7.1 + 14.4 T4 hand-off): 3 or more CONSECUTIVE bridge_run_failed within 24 h, held in memory.
//   node --test server/scheduler/degraded.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { createDegradedTracker } from './degraded.ts'

const H = 3600_000
function tracker() {
  let t = 1_000_000_000_000
  const tr = createDegradedTracker({ now: () => t })
  return { tr, adv: (ms: number) => (t += ms) }
}

test('three consecutive failures inside 24 h are degraded; two are not', () => {
  const { tr, adv } = tracker()
  tr.recordFailure()
  adv(H)
  tr.recordFailure()
  assert.equal(tr.isDegraded(), false)
  adv(H)
  tr.recordFailure()
  assert.equal(tr.isDegraded(), true)
})

test('a fire that arrived (a good bridge run) resets the streak', () => {
  const { tr } = tracker()
  tr.recordFailure()
  tr.recordFailure()
  tr.recordSuccess()
  tr.recordFailure()
  assert.equal(tr.isDegraded(), false)
  tr.recordFailure()
  tr.recordFailure()
  assert.equal(tr.isDegraded(), true)
  tr.recordSuccess()
  assert.equal(tr.isDegraded(), false)
})

test('failures older than 24 h stop counting: it recovers by itself with no event', () => {
  const { tr, adv } = tracker()
  tr.recordFailure()
  tr.recordFailure()
  tr.recordFailure()
  assert.equal(tr.isDegraded(), true)
  adv(24 * H + 1)
  assert.equal(tr.isDegraded(), false)
})

test('three failures spread over more than 24 h are not degraded', () => {
  const { tr, adv } = tracker()
  tr.recordFailure()
  adv(13 * H)
  tr.recordFailure()
  adv(13 * H)
  tr.recordFailure()
  assert.equal(tr.isDegraded(), false)
})

test('memory stays bounded however many failures arrive', () => {
  const { tr } = tracker()
  for (let i = 0; i < 10_000; i++) tr.recordFailure()
  assert.equal(tr.isDegraded(), true)
  assert.ok(tr.size() <= 16)
})
