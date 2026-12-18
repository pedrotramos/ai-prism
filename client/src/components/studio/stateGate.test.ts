// versioning-v4 (QA round 1, B3): /state reads and artifact events race. The gate orders them so a stale read never overwrites newer news.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createStateGate } from './stateGate.ts'

const s = (versionNo: number, revision: number) => ({ versionNo, revision })

test('a read issued earlier never overwrites one issued later, whichever resolves last', () => {
  const g = createStateGate()
  const a = g.begin()
  const b = g.begin()
  assert.equal(g.accept(b, s(2, 5)), true)
  assert.equal(g.accept(a, s(1, 3)), false) // the older request resolved late
})

test('an older read that resolves FIRST is still applied, then the newer one', () => {
  const g = createStateGate()
  const a = g.begin()
  const b = g.begin()
  assert.equal(g.accept(a, s(1, 3)), true)
  assert.equal(g.accept(b, s(2, 5)), true)
})

test('an artifact_version floors the version: a read below it is stale even if it is the newest request', () => {
  const g = createStateGate()
  g.noteVersion(5)
  const t = g.begin()
  assert.equal(g.accept(t, s(4, 9)), false)
  assert.equal(g.accept(g.begin(), s(5, 10)), true)
})

test('the revision only moves forward', () => {
  const g = createStateGate()
  assert.equal(g.accept(g.begin(), s(3, 8)), true)
  assert.equal(g.accept(g.begin(), s(3, 7)), false)
  assert.equal(g.accept(g.begin(), s(3, 8)), true) // equal is not stale
})

test('a read issued before a lock event cannot drive the lock; one issued after can', () => {
  const g = createStateGate()
  const before = g.begin()
  g.noteEvent() // artifact_phase / a busy answer
  const after = g.begin()
  assert.equal(g.drivesLock(before), false)
  assert.equal(g.drivesLock(after), true)
})

test('noteVersion reports whether it was news, and counts as a lock event only then', () => {
  const g = createStateGate()
  const t = g.begin()
  assert.equal(g.noteVersion(3), true)
  assert.equal(g.noteVersion(3), false)
  assert.equal(g.noteVersion(2), false)
  assert.equal(g.drivesLock(t), false)
  const u = g.begin()
  assert.equal(g.noteVersion(3), false)
  assert.equal(g.drivesLock(u), true)
})
