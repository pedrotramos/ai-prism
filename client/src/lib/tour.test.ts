// The first-visit tour's pure logic (v2-scope w1-tour): which steps can be shown, how they advance, and when it starts by itself.
//
//   node --test client/src/lib/tour.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { TOUR_STEPS, resolveTourSteps, shouldAutoStart, nextIndex, parseTourState, nextSeq } from './tour.ts'

test('the tour has 5 to 7 steps, each with a distinct anchor and its own i18n keys', () => {
  assert.ok(TOUR_STEPS.length >= 5 && TOUR_STEPS.length <= 7)
  assert.equal(new Set(TOUR_STEPS.map((s) => s.anchor)).size, TOUR_STEPS.length)
  for (const s of TOUR_STEPS) {
    assert.match(s.titleKey, /^tour\./)
    assert.match(s.bodyKey, /^tour\./)
  }
  // what the request names: new chat, composer, model picker, artifacts/studios, projects, settings, sharing
  assert.deepEqual(
    TOUR_STEPS.map((s) => s.anchor),
    ['new-chat', 'composer', 'model-picker', 'artifacts', 'projects', 'share', 'account']
  )
})

test('a step whose anchor is missing or not visible is skipped; the rest keep their order', () => {
  const present = new Set(['composer', 'model-picker', 'account'])
  const steps = resolveTourSteps((a) => (present.has(a) ? { visible: true } : null), (el) => el.visible)
  assert.deepEqual(steps.map((s) => s.anchor), ['composer', 'model-picker', 'account'])
  const hidden = resolveTourSteps((a) => ({ visible: a !== 'composer' }), (el) => el.visible)
  assert.equal(hidden.some((s) => s.anchor === 'composer'), false)
  assert.equal(resolveTourSteps(() => null, () => true).length, 0)
})

test('it starts by itself only on a successful read of not_started', () => {
  assert.equal(shouldAutoStart({ status: 'not_started', step: 0 }), true)
  assert.equal(shouldAutoStart({ status: 'skipped', step: 2 }), false)
  assert.equal(shouldAutoStart({ status: 'completed', step: 6 }), false)
  assert.equal(shouldAutoStart(null), false) // a failed read never replays it
})

test('parseTourState trusts only the three statuses', () => {
  assert.deepEqual(parseTourState({ status: 'skipped', step: 3 }), { status: 'skipped', step: 3 })
  assert.equal(parseTourState({ status: 'weird', step: 0 }), null)
  assert.equal(parseTourState(null), null)
  assert.equal(parseTourState({ error: 'x' }), null)
})

test('nextIndex moves within bounds and signals the end', () => {
  assert.equal(nextIndex(0, 1, 3), 1)
  assert.equal(nextIndex(1, -1, 3), 0)
  assert.equal(nextIndex(0, -1, 3), 0)
  assert.equal(nextIndex(2, 1, 3), 3) // past the last step = finished
})

test('nextSeq is strictly increasing even inside one millisecond (writes are ordered by click, not by arrival)', () => {
  const seqs = Array.from({ length: 50 }, () => nextSeq())
  for (let i = 1; i < seqs.length; i++) assert.ok(seqs[i]! > seqs[i - 1]!)
  assert.ok(Number.isSafeInteger(seqs[0]!))
})
