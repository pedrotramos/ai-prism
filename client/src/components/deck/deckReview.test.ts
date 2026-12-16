import test from 'node:test'
import assert from 'node:assert/strict'
import { createDeckPhaseTracker, deckReviewOf, alertLines, applySlideReview, bannerFor, chipFor, findingLines, reviewBadgeOf, reviewDismissKey, summaryView } from './deckReview.ts'
import type { ReviewSummaryLike } from './deckReview.ts'

const sum = (over: Partial<ReviewSummaryLike> = {}): ReviewSummaryLike => ({ checked: 4, fixed: 0, issues: 0, skipped: 0, remaining: {}, mode: 'full', ...over })

test('applySlideReview walks the chip: checking, fixing, then the outcome', () => {
  let r = applySlideReview(undefined, { index: 1, state: 'checking' })
  assert.deepEqual(r[1], { state: 'checking' })
  r = applySlideReview(r, { index: 1, state: 'fixing', attempt: 1 })
  assert.deepEqual(r[1], { state: 'fixing' })
  assert.deepEqual(applySlideReview(r, { index: 1, state: 'passed' })[1], { state: 'ok' })
  assert.deepEqual(applySlideReview(r, { index: 1, state: 'fixed', counts: { text_overflow: 0 } })[1], { state: 'fixed' })
})

test('applySlideReview: leftover findings are "n alerts" (the counts summed), a skipped slide says so, an unknown state changes nothing', () => {
  const r = applySlideReview(undefined, { index: 0, state: 'issues', counts: { text_overflow: 2, contrast: 1 } })
  assert.deepEqual(r[0], { state: 'alerts', n: 3, rules: { text_overflow: 2, contrast: 1 } })
  // issues with no countable finding (a vision-only one) is still an alert, never "ok"
  assert.deepEqual(applySlideReview(undefined, { index: 0, state: 'issues' })[0], { state: 'alerts', n: 1, rules: {} })
  assert.deepEqual(applySlideReview(undefined, { index: 2, state: 'skipped' })[2], { state: 'skipped' })
  const before = applySlideReview(undefined, { index: 0, state: 'checking' })
  assert.equal(applySlideReview(before, { index: 0, state: 'bogus' }), before)
  assert.equal(applySlideReview(before, { index: -1, state: 'checking' }), before)
})

test('applySlideReview never mutates its input', () => {
  const a = applySlideReview(undefined, { index: 0, state: 'checking' })
  const b = applySlideReview(a, { index: 0, state: 'passed' })
  assert.notEqual(a, b)
  assert.deepEqual(a[0], { state: 'checking' })
})

test('chipFor: a review state wins; a slide being written is "building"; a finished, unreviewed slide has no chip', () => {
  const slides = ['<section>0</section>', undefined, undefined]
  assert.deepEqual(chipFor(0, { slides, live: {}, reviews: { 0: { state: 'ok' } } }), { state: 'ok' })
  assert.deepEqual(chipFor(1, { slides, live: { 1: '<section>x' }, reviews: {} }), { state: 'building' })
  assert.deepEqual(chipFor(1, { slides, live: { 1: '<section>x' }, reviews: { 1: { state: 'checking' } } }), { state: 'checking' })
  assert.equal(chipFor(0, { slides, live: {}, reviews: {} }), null)
  assert.equal(chipFor(2, { slides, live: undefined, reviews: undefined }), null)
})

test('summaryView: nothing for a review that did not run; skipped when it could not check anything', () => {
  assert.equal(summaryView(null), null)
  assert.equal(summaryView(undefined), null)
  assert.equal(summaryView(sum({ mode: 'off', checked: 0 })), null, 'off: the operator turned it off, there is nothing to disclose')
  assert.equal(summaryView(sum({ checked: 0, skipped: 0 })), null)
  assert.deepEqual(summaryView(sum({ checked: 0, skipped: 5 })), { kind: 'skipped', checked: 0, fixed: 0, remaining: 0, skipped: 5 })
})

test('summaryView mirrors leaseOutcomeOf: passed | fixed | incomplete, and an incomplete review is never a success', () => {
  assert.equal(summaryView(sum())?.kind, 'passed')
  assert.equal(summaryView(sum({ fixed: 2 }))?.kind, 'fixed')
  for (const bad of [sum({ issues: 1 }), sum({ skipped: 1 }), sum({ remaining: { contrast: 1 } }), sum({ fixed: 3, remaining: { text_overflow: 2 } })]) {
    assert.equal(summaryView(bad)?.kind, 'incomplete', JSON.stringify(bad))
  }
  assert.deepEqual(summaryView(sum({ fixed: 3, remaining: { text_overflow: 2, contrast: 1 }, skipped: 1 })), { kind: 'incomplete', checked: 4, fixed: 3, remaining: 3, skipped: 1 })
})

test('summaryView survives a malformed persisted summary', () => {
  assert.equal(summaryView('x' as never), null)
  assert.equal(summaryView({} as never), null)
  assert.equal(summaryView({ checked: 'a', remaining: 'b' } as never), null)
  assert.equal(summaryView(sum({ remaining: { contrast: -1, text_overflow: Number.NaN } }))?.kind, 'passed')
})

test('alertLines: the leftover rules by count, then by name', () => {
  assert.deepEqual(alertLines(sum({ remaining: { contrast: 1, text_overflow: 3, crowded: 1, spacing: 0 } })), [
    { rule: 'text_overflow', n: 3 },
    { rule: 'contrast', n: 1 },
    { rule: 'crowded', n: 1 },
  ])
  assert.deepEqual(alertLines(null), [])
})

test('bannerFor: generating carries n of total only when both are known; reviewing and idle', () => {
  assert.deepEqual(bannerFor({ phase: 'generating', received: 2, total: 5 }), { key: 'deck.review.generating', vars: { n: 3, total: 5 } })
  assert.deepEqual(bannerFor({ phase: 'generating', received: 5, total: 5 }), { key: 'deck.review.generating', vars: { n: 5, total: 5 } }, 'n never exceeds the total')
  assert.deepEqual(bannerFor({ phase: 'generating' }), { key: 'versions.lock.generating', vars: {} })
  assert.deepEqual(bannerFor({ phase: 'reviewing' }), { key: 'deck.review.reviewing', vars: {} })
  assert.equal(bannerFor({ phase: null }), null)
  assert.deepEqual(bannerFor({ phase: 'busy' }), { key: 'versions.lock.busy', vars: {} })
})

test('findingLines: slide number (1-based), rule and the snippet, from the persisted findings; at most 20; malformed entries dropped', () => {
  const f = [
    { index: 1, rule: 'text_overflow', text: 'Receita cresceu 12%' },
    { index: 0, rule: 'contrast', text: '' },
  ]
  assert.deepEqual(findingLines(sum({ findings: f })), [
    { n: 2, rule: 'text_overflow', text: 'Receita cresceu 12%' },
    { n: 1, rule: 'contrast', text: '' },
  ])
  assert.deepEqual(findingLines(sum()), [], 'an older deck has none: the rule-count line is the fallback')
  assert.deepEqual(findingLines(sum({ findings: 'x' as never })), [])
  assert.deepEqual(findingLines(sum({ findings: [null, { index: -1, rule: 'a', text: 'b' }, { index: 'x', rule: 'a' }, { index: 2, rule: 7 }, { index: 3, rule: 'crowded', text: 5 }] as never })), [{ n: 4, rule: 'crowded', text: '' }])
  assert.equal(findingLines(sum({ findings: Array.from({ length: 50 }, (_, i) => ({ index: i, rule: 'contrast', text: 'x'.repeat(500) })) })).length, 20)
  assert.equal(findingLines(sum({ findings: [{ index: 0, rule: 'contrast', text: 'y'.repeat(500) }] }))[0]!.text.length, 80)
  // markup stays text: it is returned untouched for the renderer, which only ever sets text
  assert.equal(findingLines(sum({ findings: [{ index: 0, rule: 'contrast', text: '<img src=x onerror=alert(1)>' }] }))[0]!.text, '<img src=x onerror=alert(1)>')
})

test('createDeckPhaseTracker: a create (null id) and an update (persisted id) both reach the streaming deck, across deck_stream_start', () => {
  for (const id of [null, 42, '42']) {
    const t = createDeckPhaseTracker()
    assert.equal(t.onPhase(id, 'generating'), false, 'before the stream starts it is held')
    assert.equal(t.start(), 'generating', 'handed to the streaming deck at its start')
    assert.equal(t.onPhase(id, 'reviewing'), true)
    assert.equal(t.phase, 'reviewing')
    assert.equal(t.onPhase(id, 'idle'), true)
    assert.equal(t.phase, null)
  }
})

test('createDeckPhaseTracker: a phase for a different artifact never applies to the streaming deck', () => {
  const t = createDeckPhaseTracker()
  t.onPhase(42, 'generating')
  assert.equal(t.start(), 'generating')
  assert.equal(t.onPhase(7, 'reviewing'), false)
  assert.equal(t.onPhase(null, 'reviewing'), false)
  assert.equal(t.phase, 'generating', 'untouched')
  assert.equal(t.onPhase('42', 'reviewing'), true, 'the same id, whatever its type')
  // a create is not an update, and the other way round
  const c = createDeckPhaseTracker()
  c.onPhase(null, 'generating')
  c.start()
  assert.equal(c.onPhase(42, 'reviewing'), false)
})

test('createDeckPhaseTracker: no phase before the stream: the first one after it names the deck; an unknown phase unlocks', () => {
  const t = createDeckPhaseTracker()
  assert.equal(t.start(), null)
  assert.equal(t.onPhase(5, 'reviewing'), true)
  assert.equal(t.onPhase(6, 'reviewing'), false)
  assert.equal(t.onPhase(5, 'bogus'), true)
  assert.equal(t.phase, null)
})

// GET /api/decks/:id answers the row's meta SPREAD onto the deck (server/db.ts getDeck: `...(x.meta || {})`): the persisted review is `deck.review`, there is no
// `deck.meta`. A client that reads only `deck.meta.review` shows no chips, banner or summary for a reviewed deck (gate r2, item 1).
test('deckReviewOf reads the review of the deck the API really returns (meta spread at the top level)', () => {
  const review = sum({ fixed: 1, issues: 1, remaining: { text_overflow: 1 } })
  const fromApi = { id: '2', title: 'T', slides: [], format: 'html', docVersion: 2, review, revision: 3 }
  assert.deepEqual(deckReviewOf(fromApi), review)
})

test('deckReviewOf also reads a deck that carries it under meta (a version snapshot, an older shape) and ignores a missing or malformed one', () => {
  const review = sum()
  assert.deepEqual(deckReviewOf({ meta: { review } }), review)
  assert.equal(deckReviewOf({ meta: {} }), undefined)
  assert.equal(deckReviewOf({ review: 'nope' }), undefined)
  assert.equal(deckReviewOf(null), undefined)
  assert.equal(deckReviewOf(undefined), undefined)
})

test('reviewBadgeOf: alerts left give a count, unchecked slides say so, a clean or absent review gives nothing', () => {
  assert.deepEqual(reviewBadgeOf(sum({ issues: 4, remaining: { contrast: 3, crowded: 1 } })), { kind: 'alerts', n: 4 })
  assert.deepEqual(reviewBadgeOf(sum({ issues: 1, skipped: 2 })), { kind: 'unchecked' })
  assert.deepEqual(reviewBadgeOf(sum({ checked: 0, skipped: 3 })), { kind: 'unchecked' })
  assert.equal(reviewBadgeOf(sum({ fixed: 2 })), null)
  assert.equal(reviewBadgeOf(sum({ mode: 'off' })), null)
  assert.equal(reviewBadgeOf(undefined), null)
})

test('reviewDismissKey is per deck and per version', () => {
  assert.equal(reviewDismissKey(7, 3), 'prism-review-dismissed:7:v3')
  assert.notEqual(reviewDismissKey(7, 3), reviewDismissKey(7, 4))
  assert.notEqual(reviewDismissKey(7, 3), reviewDismissKey(8, 3))
})

test('summaryView carries the stop reason (budget / cancelled) and ignores anything else', () => {
  assert.equal(summaryView(sum({ issues: 1, remaining: { text_overflow: 1 }, stop: 'budget' }))?.stop, 'budget')
  assert.equal(summaryView(sum({ issues: 1, remaining: { text_overflow: 1 }, stop: 'cancelled' }))?.stop, 'cancelled')
  assert.equal(summaryView(sum({ issues: 1, remaining: { text_overflow: 1 }, stop: 'bogus' as never }))?.stop, undefined)
  assert.equal(summaryView(sum())?.stop, undefined)
})

test('F4: summaryView carries the fitted count (a whole positive number, else none)', () => {
  assert.equal(summaryView(sum({ fixed: 2, fitted: 2 } as never))?.fitted, 2)
  assert.equal(summaryView(sum({ fitted: 0 } as never))?.fitted, undefined)
  assert.equal(summaryView(sum({ fitted: -3 } as never))?.fitted, undefined)
  assert.equal(summaryView(sum({ fitted: 'x' } as never))?.fitted, undefined)
  assert.equal(summaryView(sum())?.fitted, undefined)
})

test('S2: summaryView carries the advisory count; advisory alone is not incomplete; bad values are ignored', () => {
  const clean = { checked: 3, fixed: 0, issues: 0, skipped: 0, remaining: {}, mode: 'lint' }
  assert.equal(summaryView({ ...clean, advisory: 4 } as never)?.advisory, 4)
  assert.equal(summaryView({ ...clean, advisory: 4 } as never)?.kind, 'passed')
  assert.equal(summaryView({ ...clean, advisory: -1 } as never)?.advisory, undefined)
  assert.equal(summaryView({ ...clean, advisory: 'x' } as never)?.advisory, undefined)
  assert.equal(summaryView(clean as never)?.advisory, undefined)
  assert.equal(reviewBadgeOf({ ...clean, advisory: 4 } as never), null, 'no badge for advisory alone')
})

test('S11/S7b: the vision counts and the zero-filled refusal counters never change what the Studio says', () => {
  const zero = { budget: 0, empty: 0, identical: 0, not_better: 0 }
  const plain = summaryView(sum({ checked: 3 }))
  assert.deepEqual(summaryView(sum({ checked: 3, vision: { ok: 3, issues: 0, skipped: 0, failed: 0 }, rejected: zero })), plain)
  assert.equal(plain?.kind, 'passed')
  // a failed vision call is not a finding: in 2.0.0 it neither passes nor fails the label, it is only counted
  assert.equal(summaryView(sum({ checked: 3, vision: { ok: 2, issues: 0, skipped: 0, failed: 1 } }))?.kind, 'passed')
  assert.equal(summaryView(sum({ checked: 3, issues: 1, remaining: { contrast: 1 }, vision: { ok: 2, issues: 1, skipped: 0, failed: 0 } }))?.kind, 'incomplete')
})
