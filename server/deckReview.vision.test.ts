// S11 + S7b (deck Stage 1.5, design-deck-generation §14.5): the review says what the vision pass saw, and says "zero" when it is zero.
//  - every slide review carries the vision verdict (ok | issues | skipped | failed) and its axe-incomplete count; the terminal `deck_slide_review` event carries both;
//  - a vision call that FAILED is not a pass: it is `failed`, counted in the summary, never `ok`, and it does not make the review incomplete in 2.0.0;
//  - a review that ran zero-fills every refusal reason in `summary.rejected`; absent still means "no review ran".
//   node --test server/deckReview.vision.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { createBudget, DEFAULT_LIMITS, REJECT_REASONS, leaseOutcomeOf, reviewEventOf, reviewSlide, sealReview, summarizeReviews } from './deckReview.ts'

type Loose = any

const slide = (body: string) => `<section class="slide">${body}</section>`
const BASE = slide('<h2>Receita cresceu 12%</h2><p>Meta de 2026: R$ 4,5 mi em 3 regiões</p><p>Margem estável e caixa saudável no trimestre</p>')
const brief = { kind: 'content', headline: 'Receita cresceu 12%', content: 'Meta de 2026: R$ 4,5 mi em 3 regiões' }
const report = (contrastIncomplete = 0) => ({ v: 1, stage: { w: 1280, h: 720 }, findings: [], metrics: { textElements: 3, colorDecls: 0, tokenColorDecls: 0, rawColorDecls: 0, foreignFonts: 0, adherence: 1 }, contrastIncomplete, ms: 1, work: 1 })
const hostOf = (contrastIncomplete = 0) => ({ available: async () => true, close: async () => {}, render: async () => ({ lint: report(contrastIncomplete), png: Buffer.from('PNG'), metrics: { queuedMs: 0, renderMs: 3, requestsBlocked: 0 } }) }) as Loose

async function run(over: Loose = {}) {
  const events: Array<[string, Loose]> = []
  const out = await reviewSlide({ html: BASE, brief, index: 0 }, {
    host: over.host ?? hostOf(over.incomplete ?? 0),
    fix: async () => null,
    vision: over.vision ?? null,
    budget: over.budget ?? createBudget({ ...DEFAULT_LIMITS, maxLintFixes: 1 }),
    signal: over.signal ?? new AbortController().signal,
    mode: over.mode ?? 'full',
    emit: (state: string, extra?: Loose) => events.push([state, extra]),
  } as Loose)
  return { ...out, events }
}
const terminal = (events: Array<[string, Loose]>) => events.at(-1)!

// ---- S11: the verdict ------------------------------------------------------------------------------------------------------------------------------------

test('vision ok: the review and its terminal event carry `ok` and the axe-incomplete count', async () => {
  const out = await run({ incomplete: 11, vision: async () => ({ issues: [], usage: null }) })
  assert.equal(out.review.vision, 'ok')
  assert.equal(out.review.contrastIncomplete, 11)
  const [state, extra] = terminal(out.events)
  assert.equal(state, 'passed')
  assert.equal(extra.vision, 'ok')
  assert.equal(extra.contrastIncomplete, 11)
})

test('a high vision issue is `issues`', async () => {
  const out = await run({ vision: async () => ({ issues: [{ rule: 'contrast', severity: 'high' }], usage: null }) })
  assert.equal(out.review.vision, 'issues')
  assert.equal(terminal(out.events)[1].vision, 'issues')
})

test('a vision call that throws is `failed`, never `ok`, and the slide stays passed', async () => {
  const out = await run({ incomplete: 3, vision: async () => { throw new Error('gateway down') } })
  assert.equal(out.review.vision, 'failed')
  assert.equal(out.review.outcome, 'passed')
  assert.equal(terminal(out.events)[1].vision, 'failed')
})

test('a vision reply with no JSON (null) is `failed`', async () => {
  const out = await run({ vision: async () => null })
  assert.equal(out.review.vision, 'failed')
})

test('lint mode makes no vision call: `skipped`, not failed', async () => {
  const out = await run({ mode: 'lint', vision: async () => { throw new Error('must not be called') } })
  assert.equal(out.review.vision, 'skipped')
  assert.equal(terminal(out.events)[1].vision, 'skipped')
})

test('a slide skipped before rendering still emits its known vision verdict', async () => {
  const controller = new AbortController()
  controller.abort()
  const out = await run({ signal: controller.signal, incomplete: 11 })
  assert.equal(out.review.vision, 'skipped')
  const [state, extra] = terminal(out.events)
  assert.equal(state, 'skipped')
  assert.equal(extra.vision, 'skipped')
  assert.equal('contrastIncomplete' in extra, false, 'no lint ran, so an absent count is not a measured zero')
})

test('a chart-unrendered skip emits the verdict and the axe-incomplete count the lint already measured', async () => {
  const host = { ...hostOf(6), render: async () => ({ lint: report(6), png: Buffer.from('PNG'), charts: { unrendered: 1 }, metrics: { queuedMs: 0, renderMs: 3, requestsBlocked: 0 } }) } as Loose
  const out = await run({ host })
  assert.equal(out.review.reason, 'chart_unrendered')
  assert.equal(out.review.contrastIncomplete, 6)
  const [state, extra] = terminal(out.events)
  assert.equal(state, 'skipped')
  assert.equal(extra.vision, 'skipped')
  assert.equal(extra.contrastIncomplete, 6)
})

test('a render that throws skips with the verdict and no invented count', async () => {
  const host = { ...hostOf(0), render: async () => { throw new Error('boom') } } as Loose
  const out = await run({ host })
  assert.equal(out.review.outcome, 'skipped')
  const [, extra] = terminal(out.events)
  assert.equal(extra.vision, 'skipped')
  assert.equal('contrastIncomplete' in extra, false)
})

test('a vision pass the budget refused or the user cancelled is `skipped`, not failed', async () => {
  const refused = await run({ budget: createBudget({ ...DEFAULT_LIMITS, deckTokens: 1 }), vision: async () => ({ issues: [], usage: null }) })
  assert.equal(refused.review.vision, 'skipped')
  const controller = new AbortController()
  const cancelled = await run({ signal: controller.signal, vision: async () => { controller.abort(); return null } })
  assert.equal(cancelled.review.vision, 'skipped')
})

test('reviewEventOf passes only the allowlisted verdict and a non-negative integer count', () => {
  assert.deepEqual(reviewEventOf(2, 'passed', { vision: 'ok', contrastIncomplete: 4 }), { type: 'deck_slide_review', index: 2, state: 'passed', attempt: 0, vision: 'ok', contrastIncomplete: 4 })
  const bad = reviewEventOf(2, 'passed', { vision: '<script>', contrastIncomplete: -3 })
  assert.equal('vision' in bad, false)
  assert.equal('contrastIncomplete' in bad, false)
  assert.equal(reviewEventOf(2, 'passed', { vision: 'ok', contrastIncomplete: 0 }).contrastIncomplete, 0, 'zero is evidence, kept')
})

// ---- S11: the summary ------------------------------------------------------------------------------------------------------------------------------------

const rev = (index: number, over: Loose = {}) => ({ index, outcome: 'passed', before: {}, after: {}, vision: 'ok', fixCalls: 0, renderMs: 1, ...over })

test('the summary counts the vision verdicts of the checked slides, zero-filled, and `failed` is not `ok`', () => {
  const s = summarizeReviews([rev(0, { vision: 'ok' }), rev(1, { vision: 'failed' }), rev(2, { vision: 'failed' }), rev(3, { vision: 'issues', outcome: 'issues', visionRules: ['contrast'] }), rev(4, { vision: 'skipped' })], 'full')
  assert.deepEqual(s.vision, { ok: 1, issues: 1, skipped: 1, failed: 2 })
})

test('a failed vision call does not make the review incomplete in 2.0.0', () => {
  const s = summarizeReviews([rev(0, { vision: 'failed' }), rev(1, { vision: 'ok' })], 'full')
  assert.equal(leaseOutcomeOf(s), 'passed')
})

test('the vision counts survive sealReview; a legacy summary without them stays without', () => {
  const s = summarizeReviews([rev(0)], 'full')
  assert.deepEqual(sealReview(s).vision, { ok: 1, issues: 0, skipped: 0, failed: 0 })
  const legacy = { checked: 1, fixed: 0, issues: 0, skipped: 0, remaining: {}, mode: 'full' } as Loose
  assert.equal('vision' in sealReview(legacy), false)
  assert.equal('rejected' in sealReview(legacy), false, 'absent still means no review ran')
})

// ---- S7b: zero-filled counters ---------------------------------------------------------------------------------------------------------------------------

test('a clean review has `rejected` with EVERY reason at 0', () => {
  const s = summarizeReviews([rev(0)], 'full')
  assert.deepEqual(Object.keys(s.rejected ?? {}).sort(), [...REJECT_REASONS].sort())
  assert.ok(Object.values(s.rejected ?? {}).every((n) => n === 0))
  assert.deepEqual(Object.keys(sealReview(s).rejected ?? {}).sort(), [...REJECT_REASONS].sort(), 'sealReview keeps the zeros')
})

test('zero-fill keeps the real counts and never reads a key outside the allowlist', () => {
  const s = summarizeReviews([rev(0, { rejected: { not_better: 2, constructor: 9, text_drift: 1 } })], 'lint')
  assert.equal(s.rejected?.not_better, 2)
  assert.equal(s.rejected?.text_drift, 1)
  assert.equal(s.rejected?.budget, 0)
  assert.equal(Object.keys(s.rejected ?? {}).length, REJECT_REASONS.length)
  assert.equal(Object.hasOwn(s.rejected ?? {}, 'constructor'), false)
})

test('mode off ran no review: nothing is zero-filled', () => {
  const s = summarizeReviews([], 'off')
  assert.equal('rejected' in s, false)
  assert.equal('vision' in s, false)
})

test('the terminal events stay positive-only (the harness falls back to the summary)', async () => {
  const out = await run({ vision: async () => ({ issues: [], usage: null }) })
  assert.equal('rejected' in terminal(out.events)[1], false)
  assert.equal('rejected' in reviewEventOf(0, 'passed', { rejected: { budget: 0 } }), false)
})
