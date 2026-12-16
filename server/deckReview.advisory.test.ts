// Stage 1.5 S2 (design-deck-generation §14.2 D-T1): DS-native findings (`detail.advisory === 'ds_native'`, set by the lint when it is given the DS baseline) are advisory.
// They trigger no fix call, are not "remaining", never make the review incomplete, and are summed in DeckReviewSummary.advisory. DECK_REVIEW_DS_ADVISORY=0 = strict, as before.
//   node --test server/deckReview.advisory.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { createDeckReviewer, reviewDeps, createBudget, DEFAULT_LIMITS, reviewSlide, leaseOutcomeOf, sealReview, createReviewLedger, attachReviews } from './deckReview.ts'
import { dsBaselineOf } from '../shared/slideLint/index.ts'

type Loose = any

const finding = (rule: string, severity: string, advisory = false, text = 'x') => ({ rule, severity, path: 'section>p', text, box: { x: 0, y: 0, w: 10, h: 10 }, detail: advisory ? { advisory: 'ds_native' } : {} })
const report = (...f: Loose[]) => ({ v: 1, stage: { w: 1280, h: 720 }, findings: f, metrics: { textElements: 3, colorDecls: 0, tokenColorDecls: 0, rawColorDecls: 0, foreignFonts: 0, adherence: 1 }, contrastIncomplete: 0, ms: 1, work: 1 })
const slide = (n: number) => `<section class="slide"><h2>Slide ${n}</h2><p>corpo do slide ${n} com texto suficiente para o checker</p></section>`
const TEMPLATE = { id: 1, name: 'T', tokens: { colors: { brand: '#3b4cca', paper: '#ffffff' } }, css: '.s{font-size:11px}' } as Loose

async function reviewDeck(findingsOf: (html: string) => Loose[], env: Record<string, string> = {}, slides = 2) {
  const seen: Loose[] = []
  const saved = reviewDeps.getHost
  reviewDeps.getHost = async () => ({ available: async () => true, render: async (html: string, opts: Loose) => (seen.push(opts), { lint: report(...findingsOf(html)), metrics: { queuedMs: 0, renderMs: 1, requestsBlocked: 0 } }), close: async () => {} }) as Loose
  try {
    const r = await createDeckReviewer({ token: 't', model: 'm', template: TEMPLATE, env: { DECK_VISUAL_REVIEW: 'check', DECK_REVIEW_LINT_FIXES: '2', ...env } })
    assert.ok(r)
    const outs: Loose[] = []
    for (let i = 0; i < slides; i++) outs.push(await r.reviewSlide(slide(i), { kind: 'content', headline: `S${i}` } as Loose, i, () => {}))
    return { summary: r.summary() as Loose, outs, seen }
  } finally {
    reviewDeps.getHost = saved
  }
}

test('createDeckReviewer passes dsBaselineOf(template) to every render through RenderOptions.lint', async () => {
  const { seen } = await reviewDeck(() => [])
  assert.ok(seen.length >= 2)
  for (const o of seen) assert.deepEqual(o.lint?.dsBaseline, dsBaselineOf(TEMPLATE))
})

test('an advisory-only slide: passed, 0 fix calls, nothing remaining, counted in summary.advisory, lease outcome passed', async () => {
  const { summary, outs } = await reviewDeck(() => [finding('contrast', 'warn', true), finding('text_too_small', 'warn', true)])
  for (const o of outs) {
    assert.equal(o.review.fixCalls, 0)
    assert.equal(o.review.outcome, 'passed')
  }
  assert.deepEqual(summary.remaining, {})
  assert.equal(summary.issues, 0)
  assert.equal(summary.advisory, 4, '2 findings x 2 slides')
  assert.equal(leaseOutcomeOf(summary), 'passed')
  assert.deepEqual(summary.findings ?? [], [], 'an advisory item is not a leftover finding')
})

test('a clean review has no `advisory` key at all', async () => {
  const { summary } = await reviewDeck(() => [])
  assert.equal('advisory' in summary, false)
})

test('a blocking finding beside an advisory one (end to end): the slide stays an issue, summary.remaining has only the blocking rule, advisory is counted', async () => {
  // no gateway in the test: the fix call fails (fix_failed), which is enough to see that it WAS attempted (fixCalls 1) and the slide stays an issue
  const { summary, outs } = await reviewDeck(() => [finding('text_overflow', 'error'), finding('contrast', 'warn', true)], {}, 1)
  assert.equal(outs[0].review.fixCalls >= 1, true)
  assert.deepEqual(summary.remaining, { text_overflow: 1 })
  assert.equal(summary.advisory, 1)
  assert.equal(leaseOutcomeOf(summary), 'incomplete')
})

test('DECK_REVIEW_DS_ADVISORY=0 is strict, as today: no baseline passed, advisory-tagged findings block', async () => {
  const { summary, outs, seen } = await reviewDeck(() => [finding('contrast', 'warn', true)], { DECK_REVIEW_DS_ADVISORY: '0' }, 1)
  for (const o of seen) assert.equal(o.lint?.dsBaseline, undefined)
  assert.equal(outs[0].review.outcome, 'issues')
  assert.deepEqual(summary.remaining, { contrast: 1 })
  assert.equal('advisory' in summary, false)
  assert.equal(leaseOutcomeOf(summary), 'incomplete')
})

test('the advisory count survives the seal and the ledger, and only as a non-negative integer', () => {
  const base = { checked: 2, fixed: 0, issues: 0, skipped: 0, remaining: {}, mode: 'lint' as const }
  assert.equal(sealReview({ ...base, advisory: 3 } as Loose).advisory, 3)
  assert.equal('advisory' in sealReview({ ...base, advisory: -2 } as Loose), false)
  assert.equal('advisory' in sealReview({ ...base, advisory: 'x' } as Loose), false)
  const slides = [slide(0)]
  const ledger = createReviewLedger()
  ledger.record(slides, { ...base, advisory: 5 } as Loose)
  const [block] = attachReviews([{ type: 'deck-html', slides }], ledger) as Loose[]
  assert.equal(block.review.advisory, 5)
})

test('reviewSlide with deps.advisory: the fix call hears ONLY the blocking findings; an advisory-only report makes no call', async () => {
  const heard: Loose[][] = []
  const mk = (findings: Loose[]) => ({
    host: { available: async () => true, render: async () => ({ lint: report(...findings), metrics: { queuedMs: 0, renderMs: 1, requestsBlocked: 0 } }), close: async () => {} } as Loose,
    fix: async (_h: string, f: Loose[]) => (heard.push(f), null),
    vision: null,
    budget: createBudget(DEFAULT_LIMITS),
    signal: new AbortController().signal,
    mode: 'lint' as const,
    emit: () => {},
    advisory: true,
  })
  const input = { html: slide(0), brief: { kind: 'content', headline: 'S0' } as Loose, index: 0 }
  const mixed = await reviewSlide(input, mk([finding('text_overflow', 'error'), finding('contrast', 'warn', true)]))
  assert.ok(heard.length >= 1)
  for (const f of heard) assert.deepEqual(f.map((x) => x.rule), ['text_overflow'])
  assert.deepEqual(mixed.review.after, { text_overflow: 1 })
  assert.equal(mixed.review.advisory, 1)
  heard.length = 0
  const only = await reviewSlide(input, mk([finding('contrast', 'warn', true)]))
  assert.equal(heard.length, 0)
  assert.equal(only.review.outcome, 'passed')
  assert.equal(only.review.advisory, 1)
})
