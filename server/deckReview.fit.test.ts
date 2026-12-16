// F4 (deck quality bar, 2.0.0): the deterministic fit is wired into the review loop. FIT0 runs on the first render (a slide the fit makes clean costs 0 model calls),
// the fit runs again on EVERY fix candidate before it is accepted, round 2 is sent a different input than round 1 (the post-fit best, and a measured target), the vision
// fix is told the lint findings still open, and DECK_FIT=off is the loop as it was. The render host, the fix and the vision call are stubs (no Chromium, no gateway).
//   node --test server/deckReview.fit.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { trace } from '@opentelemetry/api'
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base'
import { createBudget, createDeckReviewer, DEFAULT_LIMITS, fitOptionsOf, measuredTargetOf, reviewDeps, reviewSlide, summarizeReviews } from './deckReview.ts'
import { buildFixMessages } from './deckHtmlPolicy.ts'

type Loose = any

const slide = (body: string, attrs = '') => `<section class="slide"${attrs}>${body}</section>`
const BASE = slide('<h2>Receita cresceu 12%</h2><p>Meta de 2026: R$ 4,5 mi em 3 regiões</p><p>Margem estável e caixa saudável no trimestre</p>')
// the same slide as the fit leaves it: inline px values and the mark on the section
const FITTED = slide('<h2 style="font-size:34px">Receita cresceu 12%</h2><p style="font-size:20px">Meta de 2026: R$ 4,5 mi em 3 regiões</p><p style="font-size:20px">Margem estável e caixa saudável no trimestre</p>', ' data-prism-fit="0.88"')
const brief = { kind: 'content', headline: 'Receita cresceu 12%', content: 'Meta de 2026: R$ 4,5 mi em 3 regiões' }

const finding = (rule: string, severity: 'error' | 'warn' = 'error', detail: Loose = {}, box: Loose = { x: 0, y: 0, w: 10, h: 10 }) => ({ rule, severity, path: 'section>p', text: 'x', box, detail })
const report = (...f: Loose[]) => ({ v: 1, stage: { w: 1280, h: 720 }, findings: f, metrics: { textElements: 3, colorDecls: 0, tokenColorDecls: 0, rawColorDecls: 0, foreignFonts: 0, adherence: 1 }, contrastIncomplete: 0, ms: 1, work: 1 })
const FIT = (scale: number, outcome: 'clean' | 'fitted' | 'over_capacity') => ({ scale, outcome, steps: 3, before: 10, after: outcome === 'over_capacity' ? 10 : 0, patch: [] })

/** A host that answers by the html it is given: `answer(html)` is { lint, html?, fit? }. Records every call's options. */
function hostOf(answer: (html: string, o: Loose) => Loose) {
  const calls: Array<{ html: string; fit: unknown; hasFitKey: boolean }> = []
  const host = {
    available: async () => true,
    close: async () => {},
    render: async (html: string, o: Loose = {}) => {
      calls.push({ html, fit: o.fit, hasFitKey: 'fit' in o })
      const a = answer(html, o)
      return { lint: a.lint, ...(a.html ? { html: a.html } : {}), ...(a.fit ? { fit: a.fit } : {}), ...(o.png !== false ? { png: Buffer.from('PNG') } : {}), metrics: { queuedMs: 0, renderMs: 3, requestsBlocked: 0 } }
    },
  } as Loose
  return { host, calls }
}

function depsOf(over: Loose = {}) {
  return {
    host: over.host,
    fix: over.fix ?? (async () => null),
    vision: over.vision ?? null,
    budget: over.budget ?? createBudget(DEFAULT_LIMITS),
    signal: new AbortController().signal,
    mode: over.mode ?? 'lint',
    emit: () => {},
    ...(over.fit !== undefined ? { fit: over.fit } : {}),
  } as Loose
}
const run = (over: Loose, html = BASE) => reviewSlide({ html, brief, index: 0 }, depsOf(over))

// ---- FIT0 -------------------------------------------------------------------------------------------------------------------------------------------------------

test('FIT0: the first render asks for the fit, and a slide the fit makes clean costs 0 FIX calls and 1 render', async () => {
  let fixCalls = 0
  const { host, calls } = hostOf(() => ({ lint: report(), html: FITTED, fit: FIT(0.88, 'fitted') }))
  const out = await run({ host, fit: {}, fix: async () => (fixCalls++, null) })
  assert.equal(fixCalls, 0, 'no model call')
  assert.equal(calls.length, 1, 'one render')
  assert.deepEqual(calls[0]!.fit, {}, 'the render asked for the fit')
  assert.equal(out.html, FITTED, 'the slide the review hands on is the fitted one')
  assert.equal(out.review.outcome, 'fixed')
  assert.equal(out.review.fixCalls, 0)
  assert.deepEqual(out.review.fit, { scale: 0.88, outcome: 'fitted' })
})

// "0 model calls" is a split (design-deck-generation §5.4: `clean -> vision (1) -> deliver`): a FIT0-clean slide makes 0 FIX calls in every mode, 0 calls IN TOTAL in lint
// mode, and exactly ONE independent vision call in full mode, with no fix after it when the vision finds nothing. Fix and vision calls are counted apart.
test('FIT0-clean, lint mode: 0 fix calls and 0 calls in total (no vision pass exists in lint mode)', async () => {
  let fixCalls = 0
  let visionCalls = 0
  const { host } = hostOf(() => ({ lint: report(), html: FITTED, fit: FIT(0.88, 'fitted') }))
  const out = await run({ host, fit: {}, mode: 'lint', fix: async () => (fixCalls++, null), vision: async () => (visionCalls++, { issues: [] }) })
  assert.equal(fixCalls, 0)
  assert.equal(visionCalls, 0)
  assert.equal(out.review.fixCalls, 0)
  assert.equal(out.html, FITTED)
})

test('FIT0-clean, full mode: 0 fix calls and exactly 1 vision call; a vision that finds nothing is followed by no fix', async () => {
  let fixCalls = 0
  let visionCalls = 0
  const { host, calls } = hostOf(() => ({ lint: report(), html: FITTED, fit: FIT(0.88, 'fitted') }))
  const out = await run({ host, fit: {}, mode: 'full', fix: async () => (fixCalls++, null), vision: async () => (visionCalls++, { issues: [] }) })
  assert.equal(fixCalls, 0, 'no fix call')
  assert.equal(visionCalls, 1, 'the one independent vision pass')
  assert.equal(calls.length, 1, 'and one render: the vision looks at the PNG of the fit render')
  assert.equal(out.review.fixCalls, 0)
  assert.equal(out.review.vision, 'ok')
  assert.equal(out.html, FITTED)
})

test('FIT0-clean, full mode: a high vision issue earns the ONE vision fix (and nothing else); the lint round never ran', async () => {
  let fixCalls = 0
  let visionCalls = 0
  const { host } = hostOf(() => ({ lint: report(), html: FITTED, fit: FIT(0.88, 'fitted') }))
  await run({ host, fit: {}, mode: 'full', fix: async () => (fixCalls++, null), vision: async () => (visionCalls++, { issues: [{ rule: 'crowded', severity: 'high' as const }] }) })
  assert.equal(visionCalls, 1)
  assert.equal(fixCalls, 1, 'only the vision-driven fix')
})

test('FIT0: an untouched slide (fit clean, no html back) stays as it was and passes', async () => {
  const { host } = hostOf(() => ({ lint: report(), fit: FIT(1, 'clean') }))
  const out = await run({ host, fit: {} })
  assert.equal(out.html, BASE)
  assert.equal(out.review.outcome, 'passed')
  assert.deepEqual(out.review.fit, { scale: 1, outcome: 'clean' })
})

test('FIT0: what the fit leaves open is what the first fix is asked about (the post-fit slide and its findings, not the original)', async () => {
  const seen: Loose[] = []
  const left = finding('text_overflow')
  const { host } = hostOf((html) => (html === BASE ? { lint: report(left), html: FITTED, fit: FIT(0.64, 'over_capacity') } : { lint: report() }))
  await run({ host, fit: {}, fix: async (html: string, findings: Loose[]) => (seen.push({ html, findings }), null) })
  assert.ok(seen.length >= 1)
  assert.equal(seen[0].html, FITTED, 'the fix starts from the post-fit slide')
  assert.deepEqual(seen[0].findings.map((f: Loose) => f.rule), ['text_overflow'])
})

// ---- FIT after every candidate -----------------------------------------------------------------------------------------------------------------------------------

test('every fix candidate is rendered with the fit, and the fitted candidate is the one kept', async () => {
  const CAND = slide('<h2>Receita cresceu 12%</h2><p>Meta de 2026: R$ 4,5 mi em 3 regiões</p><p>Margem estável e caixa saudável no trimestre</p><p style="color:red"></p>')
  const CAND_FITTED = CAND.replace('<section class="slide">', '<section class="slide" data-prism-fit="0.94">')
  const { host, calls } = hostOf((html) => (html === CAND ? { lint: report(), html: CAND_FITTED, fit: FIT(0.94, 'fitted') } : { lint: report(finding('text_overflow')), fit: FIT(0.64, 'over_capacity') }))
  const out = await run({ host, fit: {}, fix: async () => ({ html: CAND }) })
  assert.ok(calls.every((c) => c.fit !== undefined), 'every render asked for the fit')
  assert.equal(calls.length, 2)
  assert.equal(out.html, CAND_FITTED)
  assert.equal(out.review.outcome, 'fixed')
  assert.deepEqual(out.review.fit, { scale: 0.94, outcome: 'fitted' })
})

test('a candidate that halves the overflow, plus the fit, is accepted (the score is read after the fit)', async () => {
  const CAND = BASE.replace('Margem', 'Margens')
  const { host } = hostOf((html) => (html === CAND ? { lint: report(finding('text_overflow')), html: FITTED, fit: FIT(0.88, 'over_capacity') } : { lint: report(finding('text_overflow'), finding('text_overflow')), fit: FIT(0.64, 'over_capacity') }))
  const out = await run({ host, fit: {}, fix: async () => ({ html: CAND }) })
  assert.equal(out.html, FITTED, 'accepted: 20 -> 10')
  assert.deepEqual(out.review.after, { text_overflow: 1 })
})

test('a candidate that is no better after the fit is refused, and the best stays (monotone)', async () => {
  const CAND = BASE.replace('Margem', 'Margens')
  const { host } = hostOf((html) => (html === CAND ? { lint: report(finding('text_overflow'), finding('text_overflow')), html: FITTED, fit: FIT(0.64, 'over_capacity') } : { lint: report(finding('text_overflow')), fit: FIT(0.64, 'over_capacity') }))
  const out = await run({ host, fit: {}, fix: async () => ({ html: CAND }) })
  assert.equal(out.html, BASE)
  assert.ok((out.review.rejected?.not_better ?? 0) >= 1)
})

// ---- round 2 and the measured target ------------------------------------------------------------------------------------------------------------------------------

test("round 2's input differs from round 1's: after an accepted round 1 the slide is the post-fit candidate", async () => {
  const C1 = BASE.replace('Margem', 'Margens')
  const C1F = FITTED.replace('Margem', 'Margens')
  const inputs: Loose[] = []
  const { host } = hostOf((html) => (html === C1 ? { lint: report(finding('text_overflow')), html: C1F, fit: FIT(0.76, 'over_capacity') } : html === BASE ? { lint: report(finding('text_overflow'), finding('text_overflow')), fit: FIT(0.64, 'over_capacity') } : { lint: report() }))
  await run({ host, fit: {}, fix: async (html: string, findings: Loose[], _s: unknown, _m: number, hint: Loose) => (inputs.push({ html, findings, hint }), { html: inputs.length === 1 ? C1 : C1F.replace('Receita', 'Receitas') }) })
  assert.equal(inputs.length, 2)
  assert.equal(inputs[0].html, BASE)
  assert.equal(inputs[1].html, C1F, 'round 2 starts from what round 1 left, after the fit')
  assert.notDeepEqual(inputs[1], inputs[0])
})

test("round 2's input differs from round 1's even when round 1 was refused (the call says so and carries the target again)", async () => {
  const inputs: Loose[] = []
  const bad = finding('text_overflow', 'error', { reason: 'clipped', scrollH: 300, clientH: 200 }, { x: 0, y: 0, w: 400, h: 200 })
  const { host } = hostOf(() => ({ lint: report(bad), fit: FIT(0.64, 'over_capacity') }))
  await run({ host, fit: {}, fix: async (html: string, findings: Loose[], _s: unknown, _m: number, hint: Loose) => (inputs.push({ html, findings, hint }), { html: BASE.replace('Margem', 'Margens') }) })
  assert.equal(inputs.length, 2)
  assert.notDeepEqual(inputs[1], inputs[0])
  assert.equal(inputs[0].hint.round, 1)
  assert.equal(inputs[1].hint.round, 2)
  assert.equal(inputs[1].hint.retry, true)
  assert.equal(inputs[0].hint.retry, false)
  assert.ok(inputs[1].hint.target.pct > 0)
})

test('the measured target is the overflow as a share of the box, clamped; no overflow measure, no target', () => {
  assert.deepEqual(measuredTargetOf([finding('text_overflow', 'error', { reason: 'clipped', scrollH: 300, clientH: 200 }, { x: 0, y: 0, w: 400, h: 200 })]), { px: 100, pct: 50 })
  assert.deepEqual(measuredTargetOf([finding('out_of_bounds', 'error', { by: 40 }, { x: 0, y: 650, w: 400, h: 110 })]), { px: 40, pct: 37 })
  assert.deepEqual(measuredTargetOf([finding('out_of_bounds', 'error', { by: 40 }, { x: 0, y: 650, w: 400, h: 110 }), finding('text_overflow', 'error', { reason: 'outside_clip', by: 10 }, { x: 0, y: 0, w: 10, h: 100 })]), { px: 40, pct: 37 }, 'the worst one')
  assert.equal(measuredTargetOf([finding('out_of_bounds', 'error', { by: 5000 }, { x: 0, y: 0, w: 10, h: 20 })])!.pct, 90, 'clamped')
  assert.equal(measuredTargetOf([finding('contrast')]), null)
  assert.equal(measuredTargetOf([]), null)
})

test('the fix prompt carries the target ("reduce the content height by X%") only when there is one, and is unchanged otherwise', () => {
  const f = [finding('text_overflow')]
  const plain = buildFixMessages(null, BASE, f as Loose)
  assert.deepEqual(buildFixMessages(null, BASE, f as Loose, undefined), plain, 'no hint: the same messages')
  assert.deepEqual(buildFixMessages(null, BASE, f as Loose, { round: 1, retry: false }), plain, 'a hint without a target adds nothing')
  const withT = JSON.stringify(buildFixMessages(null, BASE, f as Loose, { round: 2, retry: true, target: { pct: 25, px: 90 } }))
  assert.match(withT, /25%/)
  assert.match(withT, /90 ?px/)
  assert.notEqual(withT, JSON.stringify(plain))
})

// ---- the vision fix ---------------------------------------------------------------------------------------------------------------------------------------------------

test('the vision fix is told the lint findings still open as well as the vision issue', async () => {
  const left = finding('spacing', 'warn')
  const seen: Loose[] = []
  const { host } = hostOf(() => ({ lint: report(left), fit: FIT(1, 'clean') }))
  const vision = async () => ({ issues: [{ rule: 'crowded', severity: 'high' as const, where: 'w', description: 'd' }] })
  await run({ host, fit: {}, mode: 'full', vision, fix: async (html: string, findings: Loose[]) => (seen.push(findings.map((f: Loose) => f.rule)), null) })
  // lint round 1 (spacing), lint round 2 does not run (no error); then the vision fix
  assert.deepEqual(seen.at(-1), ['spacing', 'crowded'])
})

// ---- bounds ---------------------------------------------------------------------------------------------------------------------------------------------------------

test('bounded: fix calls never pass maxLintFixes + maxVisionFixes, and renders never pass 1 + fix calls', async () => {
  let n = 0
  const { host, calls } = hostOf(() => ({ lint: report(finding('text_overflow')), fit: FIT(0.64, 'over_capacity') }))
  const vision = async () => ({ issues: [{ rule: 'crowded', severity: 'high' as const }] })
  const out = await run({ host, fit: {}, mode: 'full', vision, fix: async () => ({ html: BASE.replace('Margem', `Margem${++n}`) }) })
  assert.ok(out.review.fixCalls <= DEFAULT_LIMITS.maxLintFixes + DEFAULT_LIMITS.maxVisionFixes)
  assert.ok(calls.length <= 1 + out.review.fixCalls)
  assert.equal(out.html, BASE, 'never worse than the original')
})

// ---- DECK_FIT=off ---------------------------------------------------------------------------------------------------------------------------------------------------

test('fit off: the host is asked exactly as before (no fit key), and the review is what it was', async () => {
  const CAND = BASE.replace('Margem', 'Margens')
  const { host, calls } = hostOf((html) => (html === CAND ? { lint: report() } : { lint: report(finding('text_overflow')) }))
  let hint: Loose = 'unset'
  const out = await run({ host, fix: async (_h: string, _f: Loose[], _s: unknown, _m: number, h: Loose) => ((hint = h), { html: CAND }) })
  assert.ok(calls.every((c) => !c.hasFitKey), 'no `fit` option on any render')
  assert.equal(out.html, CAND)
  assert.equal(out.review.fit, undefined)
  assert.equal(hint, undefined, 'the fix call has no hint (its prompt is the old one)')
})

test('DECK_FIT: on by default, off with off/0/false/no; the options it hands the host are the defaults', () => {
  assert.deepEqual(fitOptionsOf({}), {})
  assert.deepEqual(fitOptionsOf({ DECK_FIT: 'on' }), {})
  for (const v of ['off', '0', 'false', 'no', ' OFF ']) assert.equal(fitOptionsOf({ DECK_FIT: v }), undefined, v)
  assert.deepEqual(fitOptionsOf({ DECK_FIT: 'banana' }), {}, 'anything else is the default (on)')
})

test('createDeckReviewer: DECK_FIT=off renders without the fit, the default renders with it', async () => {
  const saved = reviewDeps.getHost
  try {
    for (const [env, expectFit] of [[{}, true], [{ DECK_FIT: 'off' }, false]] as const) {
      const { host, calls } = hostOf(() => ({ lint: report(), fit: FIT(1, 'clean') }))
      reviewDeps.getHost = async () => host
      const r = await createDeckReviewer({ token: 't', model: 'm', env: { DECK_VISUAL_REVIEW: 'check', ...env } })
      await r!.reviewSlide(BASE, brief as Loose, 0, () => {})
      assert.equal(calls[0]!.hasFitKey, expectFit, JSON.stringify(env))
    }
  } finally {
    reviewDeps.getHost = saved
  }
})

// ---- the summary and the telemetry -------------------------------------------------------------------------------------------------------------------------------

const rev = (index: number, fit?: Loose) => ({ index, outcome: 'fixed' as const, before: {}, after: {}, vision: 'skipped' as const, fixCalls: 0, renderMs: 1, ...(fit ? { fit } : {}) })

test('summary.fitted counts the slides the fit changed; it is absent when none (a review without the fit is unchanged)', () => {
  const s = summarizeReviews([rev(0, { scale: 0.88, outcome: 'fitted' }), rev(1, { scale: 1, outcome: 'clean' }), rev(2, { scale: 0.64, outcome: 'over_capacity' }), rev(3, { scale: 1, outcome: 'over_capacity' }), rev(4)], 'lint')
  assert.equal(s.fitted, 2)
  const none = summarizeReviews([rev(0, { scale: 1, outcome: 'clean' }), rev(1)], 'lint')
  assert.equal('fitted' in none, false)
})

test('the deck_review span carries fit_clean/fit_fitted/fit_over_capacity, fit_scale_p50 and fit_steps_sum, counts only', async () => {
  const exporter = new InMemorySpanExporter()
  const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
  trace.disable()
  assert.ok(trace.setGlobalTracerProvider(provider))
  const saved = reviewDeps.getHost
  const SECRET = 'ZZ-SECRET-FIT-TEXT'
  const answers = [() => ({ lint: report(), fit: FIT(1, 'clean') }), () => ({ lint: report(), html: FITTED, fit: FIT(0.88, 'fitted') }), () => ({ lint: report(), html: FITTED, fit: FIT(0.76, 'fitted') })]
  let i = 0
  reviewDeps.getHost = async () => hostOf(() => answers[i++ % answers.length]!()).host
  try {
    const r = await createDeckReviewer({ token: 't', model: 'm', env: { DECK_VISUAL_REVIEW: 'check' } })
    for (let k = 0; k < 3; k++) await r!.reviewSlide(slide(`<h2>${SECRET} ${k}</h2>`), { kind: 'content', headline: SECRET } as Loose, k, () => {})
    const summary = r!.summary()
    assert.equal(summary.fitted, 2)
    await provider.forceFlush()
    const span = exporter.getFinishedSpans().find((s) => s.name === 'deck_review')!
    assert.equal(span.attributes.fit_clean, 1)
    assert.equal(span.attributes.fit_fitted, 2)
    assert.equal(span.attributes.fit_over_capacity ?? 0, 0)
    assert.equal(span.attributes.fit_scale_p50, 0.88)
    assert.equal(span.attributes.fit_steps_sum, 9)
    assert.ok(!JSON.stringify(span.attributes).includes(SECRET))
  } finally {
    reviewDeps.getHost = saved
    trace.disable()
  }
})
