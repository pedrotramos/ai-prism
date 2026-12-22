// The review orchestrator (design-slides §4.4, T7): monotonic acceptance, the content guards, the budgets (per slide, per deck, tail, tokens), the vision step,
// and the degraded paths. The render host, the fix call and the vision call are injected: no Chromium, no gateway.
//   node --test server/deckReview.test.ts
import test, { describe } from 'node:test'
import assert from 'node:assert/strict'
import { createBudget, budgetFromEnv, DEFAULT_LIMITS, reviewSlide, checkContent, acceptCandidate, parseVisionIssues, summarizeReviews, reviewModeOf, leaseOutcomeOf, createReviewLedger, attachReviews, acceptVisionCandidate, defaultFixEstimate, INPUT_ESTIMATE_MARGIN, reviewEventOf, createDeckReviewer, reviewDeps } from './deckReview.ts'
import { RenderError } from './slideRender/host.ts'
import type { LintRule } from '../shared/slideLint/types.ts'
import { trace } from '@opentelemetry/api'
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base'
type Loose = any // the stubs replay arbitrary reports, the assertions read arbitrary fields

const slide = (body: string, attrs = '') => `<section class="slide"${attrs}>${body}</section>`
const BASE = slide('<h2>Receita cresceu 12%</h2><p>Meta de 2026: R$ 4,5 mi em 3 regiões</p><p>Margem estável e caixa saudável no trimestre</p>')

const finding = (rule: LintRule, severity: 'error' | 'warn' = 'error', path = 'section>p') => ({ rule, severity, path, text: 'x', box: { x: 0, y: 0, w: 10, h: 10 }, detail: {} })
const report = (...f: Array<ReturnType<typeof finding>>) => ({ v: 1, stage: { w: 1280, h: 720 }, findings: f, metrics: { textElements: 3, colorDecls: 0, tokenColorDecls: 0, rawColorDecls: 0, foreignFonts: 0, adherence: 1 }, contrastIncomplete: 0, ms: 1, work: 1 })

// a host whose report is looked up by the slide's html
function hostOf(reports: (html: string) => Loose, opts: { png?: boolean; fail?: unknown } = {}) {
  const calls: Array<{ html: string; png: boolean | undefined }> = []
  const host = {
    available: async () => true,
    render: async (html: string, o: Loose = {}) => {
      calls.push({ html, png: o.png })
      if (opts.fail) throw opts.fail
      return { lint: reports(html), ...(o.png !== false ? { png: Buffer.from('PNG') } : {}), metrics: { queuedMs: 0, renderMs: 7, requestsBlocked: 0 } }
    },
    close: async () => {},
  }
  return { host: host as Loose, calls }
}

const brief = { kind: 'content', headline: 'Receita cresceu 12%', content: 'Meta de 2026: R$ 4,5 mi em 3 regiões' }
const noSignal = new AbortController().signal
function depsOf(over: Loose = {}) {
  const states: string[] = []
  const budget = over.budget ?? createBudget(DEFAULT_LIMITS)
  const d: Loose = {
    host: over.host,
    fix: over.fix ?? (async () => null),
    vision: over.vision ?? null,
    budget,
    signal: over.signal ?? noSignal,
    mode: over.mode ?? 'lint',
    ...(over.estimateFixTokens ? { estimateFixTokens: over.estimateFixTokens } : {}),
    emit: (s: string) => states.push(s),
  }
  return { d, states, budget }
}
const input = (html = BASE, index = 0) => ({ html, brief, index })

// ---- the score and the acceptance rule ------------------------------------------------------------------------------------------------------------------

test('acceptance is monotonic: only a strictly lower score with no new error rule is kept', () => {
  const cur = report(finding('text_overflow'), finding('misalignment', 'warn')) // 11
  assert.equal(acceptCandidate(cur, report(finding('misalignment', 'warn'))), true, 'lower score, nothing new')
  assert.equal(acceptCandidate(cur, report(finding('text_overflow'), finding('misalignment', 'warn'))), false, 'equal is not better')
  assert.equal(acceptCandidate(cur, report(finding('text_overflow'), finding('misalignment', 'warn'), finding('spacing', 'warn'))), false, 'worse')
  assert.equal(acceptCandidate(cur, report(finding('contrast'))), false, 'a lower score that brings a NEW error rule (10 < 11) is refused')
  assert.equal(acceptCandidate(cur, report()), true, 'clean')
  assert.equal(acceptCandidate(report(finding('contrast')), report(finding('contrast', 'warn'))), true, 'an error rule that only shrinks is not new')
})

// ---- the content guards ---------------------------------------------------------------------------------------------------------------------------------

test('guards: the same text and numbers pass, restyled markup included', () => {
  const after = slide('<div style="display:flex;gap:8px"><h2 style="font-size:40px">Receita cresceu 12%</h2></div><p style="font-size:22px">Meta de 2026: R$ 4,5 mi em 3 regiões</p><p>Margem estável e caixa saudável no trimestre</p>')
  assert.deepEqual(checkContent({ before: BASE, after, briefText: '' }), { ok: true })
})

test('guards: a number that is dropped, changed or invented rejects the candidate', () => {
  const dropped = slide('<h2>Receita cresceu</h2><p>Meta de 2026: R$ 4,5 mi em 3 regiões</p><p>Margem estável e caixa saudável no trimestre</p>')
  const changed = slide('<h2>Receita cresceu 15%</h2><p>Meta de 2026: R$ 4,5 mi em 3 regiões</p><p>Margem estável e caixa saudável no trimestre</p>')
  const invented = slide('<h2>Receita cresceu 12%</h2><p>Meta de 2026: R$ 4,5 mi em 3 regiões</p><p>Margem estável e caixa saudável no trimestre, 99 clientes</p>')
  assert.deepEqual(checkContent({ before: BASE, after: dropped, briefText: '' }), { ok: false, reason: 'numbers_dropped' })
  assert.equal((checkContent({ before: BASE, after: changed, briefText: '' }) as Loose).ok, false)
  assert.deepEqual(checkContent({ before: BASE, after: invented, briefText: '' }), { ok: false, reason: 'numbers_invented' })
})

test('guards: a number of the brief that the slide lacked may come back, anything else may not', () => {
  const lacking = slide('<h2>Receita cresceu</h2><p>Meta de 2026 em regiões</p><p>Margem estável e caixa saudável no trimestre</p>')
  const restored = slide('<h2>Receita cresceu 12%</h2><p>Meta de 2026 em 3 regiões</p><p>Margem estável e caixa saudável no trimestre</p>')
  assert.equal(checkContent({ before: lacking, after: restored, briefText: 'Receita cresceu 12%. Meta de 2026 em 3 regiões' }).ok, true)
  assert.equal(checkContent({ before: lacking, after: restored, briefText: '' }).ok, false)
})

test('guards: numbers are compared as multisets with their sign; a brief number returns only as many times as the brief has it', () => {
  const twice = slide('<p>Receita 7</p><p>Margem 7</p><p>Crescimento 8</p>')
  assert.deepEqual(checkContent({ before: twice, after: twice.replace('Margem 7', 'Margem 8'), briefText: '' }), { ok: false, reason: 'numbers_dropped' }, 'a repeated value cannot lose an occurrence')
  assert.deepEqual(checkContent({ before: twice, after: twice.replace('Margem 7', 'Margem 7 e 7'), briefText: '' }), { ok: false, reason: 'numbers_invented' }, 'nor gain one')
  const neg = slide('<p>Lucro -12 neste trimestre</p><p>Outro texto de apoio aqui</p>')
  assert.equal(checkContent({ before: neg, after: neg.replace('-12', '12'), briefText: '' }).ok, false, 'a sign flip is a different number')
  assert.equal(checkContent({ before: neg, after: neg.replace('-12', '−12'), briefText: '' }).ok, true, 'a typographic minus is the same sign')
  const lacking = slide('<p>Receita cresceu</p><p>Outro texto de apoio aqui</p>')
  const brief = 'Receita cresceu 12%'
  assert.equal(checkContent({ before: lacking, after: lacking.replace('cresceu', 'cresceu 12%'), briefText: brief }).ok, true, 'the brief has it once: it may return once')
  assert.equal(checkContent({ before: lacking, after: lacking.replace('cresceu', 'cresceu 12% (12%)'), briefText: brief }).ok, false, 'not twice')
  const has = lacking.replace('cresceu', 'cresceu 12%')
  assert.equal(checkContent({ before: has, after: has.replace('Outro', '12% Outro'), briefText: brief }).ok, false, 'a number the slide already has gains nothing from the brief')
})

test('guards: swapping one remote URL for another is a new remote resource (identity, not count)', () => {
  const before = slide('<p>Receita 7 e margem 9 estáveis</p><img src="https://a.example/x.png"><div style="background:url(https://a.example/bg.png)"></div>')
  assert.equal(checkContent({ before, after: before.replace('x.png', 'y.png'), briefText: '' }).ok, false, 'img src swapped')
  assert.equal(checkContent({ before, after: before.replace('bg.png', 'other.png'), briefText: '' }).ok, false, 'css url swapped')
  assert.equal(checkContent({ before, after: before.replace('<p>', '<p style="font-size:20px">'), briefText: '' }).ok, true, 'the same URLs stay')
  const srcset = slide('<p>Receita 7 e margem 9 estáveis</p><img srcset="https://a.example/1.png 1x, https://a.example/2.png 2x">')
  assert.equal(checkContent({ before: srcset, after: srcset.replace('2.png', '3.png'), briefText: '' }).ok, false, 'srcset entry swapped')
})

test('guards: unsafe markup the input already has cannot change — a replaced script, handler or javascript: URL is refused, an untouched one is not a new risk', () => {
  const before = slide('<p>Receita 7 e margem 9 estáveis</p><script>one()</script><img src="data:image/png;base64,AAAA" onerror="a()"><a href="javascript:b()">x</a>')
  assert.equal(checkContent({ before, after: before.replace('one()', 'two()'), briefText: '' }).ok, false, 'script body changed')
  assert.equal(checkContent({ before, after: before.replace('a()', 'c()'), briefText: '' }).ok, false, 'handler changed')
  assert.equal(checkContent({ before, after: before.replace('b()', 'd()'), briefText: '' }).ok, false, 'javascript: URL changed')
  assert.equal(checkContent({ before, after: before.replace('<p>', '<p onclick="e()">'), briefText: '' }).ok, false, 'a handler added')
  assert.equal(checkContent({ before, after: before.replace('<p>', '<p style="font-size:20px">'), briefText: '' }).ok, true, 'the same unsafe markup, restyled around: nothing new')
})

test('guards: a DS image keeps its src as well as its id (a swapped src with the same id is refused)', () => {
  const before = slide('<p>Receita 7 e margem 9 estáveis</p><img data-ds-asset-id="mark" src="data:image/png;base64,AAAA" alt="">')
  assert.equal(checkContent({ before, after: before.replace('AAAA', 'BBBB'), briefText: '' }).ok, false)
  assert.equal(checkContent({ before, after: before.replace('<p>', '<p style="font-size:20px">'), briefText: '' }).ok, true)
})

test('guards: text that drifts (token Jaccard below 0.85) is rejected, a small reflow is not', () => {
  const drift = slide('<h2>Receita cresceu 12%</h2><p>Meta de 2026: R$ 4,5 mi em 3 regiões</p><p>Completamente outro parágrafo inventado pelo modelo sobre estratégia</p>')
  assert.deepEqual(checkContent({ before: BASE, after: drift, briefText: '' }), { ok: false, reason: 'text_drift' })
  const cut = slide('<h2>Receita cresceu 12%</h2><p>Meta de 2026: R$ 4,5 mi em 3 regiões</p>')
  assert.deepEqual(checkContent({ before: BASE, after: cut, briefText: '' }), { ok: false, reason: 'text_drift' }, 'dropped text is drift too')
})

test('guards: images — a remote src is refused, a data URI is kept, a DS asset can be neither dropped nor invented', () => {
  const dataImg = '<img alt="" src="data:image/png;base64,AAAA">'
  const withData = slide(`<h2>Receita cresceu 12%</h2>${dataImg}<p>Meta de 2026: R$ 4,5 mi em 3 regiões</p><p>Margem estável e caixa saudável no trimestre</p>`)
  assert.equal(checkContent({ before: withData, after: withData.replace('AAAA', 'BBBB'), briefText: '' }).ok, true)
  const remote = withData.replace(dataImg, '<img alt="" src="https://evil.example/x.png">')
  assert.deepEqual(checkContent({ before: withData, after: remote, briefText: '' }), { ok: false, reason: 'remote_image' })
  const withAsset = BASE.replace('<h2>', '<img data-ds-asset-id="motif-1" alt=""><h2>')
  assert.deepEqual(checkContent({ before: withAsset, after: BASE, briefText: '' }), { ok: false, reason: 'asset_dropped' })
  assert.deepEqual(checkContent({ before: BASE, after: withAsset, briefText: '' }), { ok: false, reason: 'asset_invented' })
  assert.deepEqual(checkContent({ before: withAsset, after: withAsset.replace('motif-1', 'motif-2'), briefText: '' }), { ok: false, reason: 'asset_invented' })
  assert.equal(checkContent({ before: withAsset, after: withAsset.replace('<h2>', '<h2 style="font-size:30px">'), briefText: '' }).ok, true)
})

test('guards: a candidate with no <section>, or script and handlers, is refused', () => {
  assert.equal(checkContent({ before: BASE, after: '<div>nada</div>', briefText: '' }).ok, false)
})

// ---- reviewSlide: the loop --------------------------------------------------------------------------------------------------------------------------------

test('a clean slide passes with no model call and no fix', async () => {
  const { host } = hostOf(() => report())
  let fixes = 0
  const { d, states } = depsOf({ host, fix: async () => (fixes++, null) })
  const out = await reviewSlide(input(), d)
  assert.equal(out.review.outcome, 'passed')
  assert.equal(out.html, BASE)
  assert.equal(fixes, 0)
  assert.equal(out.review.fixCalls, 0)
  assert.deepEqual(states, ['checking', 'passed'])
})

test('a fix that lowers the score is accepted; the slide is `fixed` with before and after counts', async () => {
  const FIXED = BASE.replace('<h2>', '<h2 style="font-size:36px">')
  const { host } = hostOf((h) => (h === BASE ? report(finding('text_overflow')) : report()))
  const { d, states } = depsOf({ host, fix: async () => ({ html: FIXED, usage: { prompt_tokens: 100, completion_tokens: 50 } }) })
  const out = await reviewSlide(input(), d)
  assert.equal(out.html, FIXED)
  assert.equal(out.review.outcome, 'fixed')
  assert.equal(out.review.before.text_overflow, 1)
  assert.equal(out.review.after.text_overflow ?? 0, 0)
  assert.equal(out.review.fixCalls, 1)
  assert.deepEqual(states, ['checking', 'fixing', 'fixed'])
})

test('a fix that does not lower the score is dropped: the original html survives, outcome `issues`', async () => {
  const WORSE = BASE.replace('<h2>', '<h2 style="font-size:60px">')
  const { host } = hostOf((h) => (h === BASE ? report(finding('text_overflow')) : report(finding('text_overflow'), finding('text_overlap'))))
  const { d } = depsOf({ host, fix: async () => ({ html: WORSE, usage: null }) })
  const out = await reviewSlide(input(), d)
  assert.equal(out.html, BASE, 'the loop can never make a slide worse')
  assert.equal(out.review.outcome, 'issues')
  assert.equal(out.review.fixCalls, 2, 'both lint rounds were spent')
})

test('a fix that drops a number is refused even though its lint is clean', async () => {
  const DROPPED = slide('<h2>Receita cresceu</h2><p>Meta de 2026: R$ 4,5 mi em 3 regiões</p><p>Margem estável e caixa saudável no trimestre</p>')
  const { host, calls } = hostOf((h) => (h === BASE ? report(finding('text_overflow')) : report()))
  const { d } = depsOf({ host, fix: async () => ({ html: DROPPED, usage: null }) })
  const out = await reviewSlide(input(), d)
  assert.equal(out.html, BASE)
  assert.equal(out.review.outcome, 'issues')
  assert.ok(!calls.some((c) => c.html === DROPPED), 'a guarded candidate is not even rendered')
})

test('the second round runs only while errors remain; at most `maxLintFixes` fix calls per slide', async () => {
  const seen: string[] = []
  let n = 0
  const mk = () => BASE.replace('<h2>', `<h2 data-r="${++n}">`)
  const { host } = hostOf((h) => (h === BASE ? report(finding('text_overflow'), finding('text_overlap')) : h.includes('data-r="1"') ? report(finding('text_overflow')) : report(finding('text_overflow'))))
  const { d } = depsOf({ host, fix: async (html: string) => (seen.push(html), { html: mk(), usage: null }) })
  const out = await reviewSlide(input(), d)
  assert.equal(seen.length, 2, 'exactly two lint fixes')
  assert.equal(seen[1]!.includes('data-r="1"'), true, 'round two fixes the best so far (the accepted round one)')
  assert.equal(out.review.fixCalls, 2)
  assert.equal(out.review.outcome, 'issues', 'an error is left')
})

test('warnings alone get one fix round and no more, and a warning that survives is an issue', async () => {
  let fixes = 0
  const { host } = hostOf((h) => (h === BASE ? report(finding('misalignment', 'warn')) : report(finding('misalignment', 'warn'))))
  const { d } = depsOf({ host, fix: async () => (fixes++, { html: BASE.replace('<h2>', '<h2 id="a">'), usage: null }) })
  const out = await reviewSlide(input(), d)
  assert.equal(fixes, 1)
  assert.equal(out.review.outcome, 'issues', 'any finding left after the fixes makes the slide `issues`, warnings included')
  assert.equal(out.review.after.misalignment, 1)
})

// ---- budgets ----------------------------------------------------------------------------------------------------------------------------------------------------

test('budget: the deck allows `deckFixCalls` fix calls across slides; the rest stay `issues` with reason budget and spend nothing', async () => {
  const budget = createBudget({ ...DEFAULT_LIMITS, deckFixCalls: 3 })
  const { host } = hostOf(() => report(finding('text_overflow')))
  let fixes = 0
  const mkDeps = () => depsOf({ host, budget, fix: async () => (fixes++, null) }).d
  const outs = []
  for (let i = 0; i < 4; i++) outs.push(await reviewSlide(input(BASE, i), mkDeps()))
  assert.equal(fixes, 3, 'the 4th slide made no model call')
  assert.equal(outs[3]!.review.outcome, 'issues')
  assert.equal(outs[3]!.review.reason, 'budget')
  assert.equal(outs[3]!.review.fixCalls, 0)
  assert.equal(budget.fixCalls, 3)
})

test('budget: a fix call is counted when it is made, even if it comes back empty', async () => {
  const budget = createBudget(DEFAULT_LIMITS)
  const { host } = hostOf(() => report(finding('text_overflow')))
  await reviewSlide(input(), depsOf({ host, budget, fix: async () => null }).d)
  assert.equal(budget.fixCalls >= 1, true)
})

test('budget: the tail — after the last slide is generated the review has `tailMs`; later slides are skipped (reason budget), slides in flight before it are not', async () => {
  let t = 1_000
  const budget = createBudget({ ...DEFAULT_LIMITS, tailMs: 90_000 }, () => t)
  const { host } = hostOf(() => report(finding('text_overflow')))
  assert.equal(budget.tailExpired(), false, 'no tail before the last slide is generated')
  t += 500_000
  assert.equal(budget.tailExpired(), false, 'generation time never counts against the tail')
  budget.startTail()
  t += 89_999
  assert.equal(budget.tailExpired(), false)
  const ok = await reviewSlide(input(), depsOf({ host, budget, fix: async () => null }).d)
  assert.notEqual(ok.review.outcome, 'skipped')
  t += 2
  assert.equal(budget.tailExpired(), true)
  const late = await reviewSlide(input(), depsOf({ host, budget, fix: async () => assert.fail('no call past the tail') }).d)
  assert.equal(late.review.outcome, 'skipped')
  assert.equal(late.review.reason, 'budget')
  assert.equal(late.html, BASE, 'delivered as generated')
})

test('budget: tokens are reserved before the call, settled with the real usage, and a call that no longer fits is refused', async () => {
  const budget = createBudget({ ...DEFAULT_LIMITS, deckTokens: 3_000 })
  const { host } = hostOf(() => report(finding('text_overflow')))
  let fixes = 0
  const fix = async () => (fixes++, { html: BASE.replace('<h2>', `<h2 data-n="${fixes}">`), usage: { prompt_tokens: 900, completion_tokens: 300 } })
  const deps = () => depsOf({ host, budget, fix, estimateFixTokens: () => 1_000 }).d
  const first = await reviewSlide(input(), deps())
  // 1,000 reserved for the input + up to 1,024 for the output; the real call used 1,200, so the next one (needs 1,000 + 264) still fits in 1,800 left
  assert.equal(budget.tokens, 2_400, 'two rounds, 1,200 each, settled with the real usage')
  assert.equal(budget.reserved, 0, 'nothing stays reserved once the calls settled')
  assert.equal(fixes, 2)
  assert.equal(first.review.fixCalls, 2)
  const next = await reviewSlide(input(), deps())
  assert.equal(fixes, 2, '600 tokens are left: no later slide calls the model')
  assert.equal(next.review.reason, 'budget')
  assert.ok(budget.tokens <= budget.limits.deckTokens)
})

test('budget: a fix is asked for at most the tokens that are left (the gateway request carries the cap)', async () => {
  const budget = createBudget({ ...DEFAULT_LIMITS, deckTokens: 1_500 })
  const { host } = hostOf(() => report(finding('text_overflow')))
  const asked: number[] = []
  const fix = async (_h: string, _f: unknown, _s: AbortSignal, maxTokens: number) => (asked.push(maxTokens), null)
  await reviewSlide(input(), depsOf({ host, budget, fix, estimateFixTokens: () => 1_000 }).d)
  assert.deepEqual(asked, [500], '1,500 - 1,000 reserved for the input = 500 for the output, not the 1,024 the slide would like')
})

test('the input estimate carries a margin: the default estimate is 25% over chars/3', () => {
  assert.equal(INPUT_ESTIMATE_MARGIN, 1.25)
  const html = 'x'.repeat(900)
  const findings = [{ rule: 'text_overflow' }]
  const raw = Math.ceil((3_000 + 900 + JSON.stringify(findings).length) / 3)
  assert.equal(defaultFixEstimate(html, findings), Math.ceil(raw * 1.25))
})

test('budget: a model call whose reply carries no usage is charged its whole reservation (fail closed)', async () => {
  const budget = createBudget({ ...DEFAULT_LIMITS, deckTokens: 10_000 })
  const { host } = hostOf(() => report(finding('text_overflow')))
  await reviewSlide(input(), depsOf({ host, budget, fix: async () => ({ html: '', usage: null }), estimateFixTokens: () => 1_000 }).d)
  assert.equal(budget.tokens, 4_048, 'two rounds of 1,000 + 1,024 reserved, each charged in full')
  assert.equal(budget.reserved, 0)
})

test('budget: concurrent slides never over-admit — the reservation is taken before the call starts, so only one of two fits', async () => {
  const budget = createBudget({ ...DEFAULT_LIMITS, deckTokens: 2_500 })
  const { host } = hostOf(() => report(finding('text_overflow')))
  let started = 0
  let release!: () => void
  const gate = new Promise<void>((r) => (release = r))
  let markStarted!: () => void
  const firstStarted = new Promise<void>((r) => (markStarted = r))
  const fix = async () => {
    started++
    markStarted()
    await gate
    return { html: '', usage: { prompt_tokens: 600, completion_tokens: 100 } }
  }
  const deps = () => depsOf({ host, budget, fix, estimateFixTokens: () => 1_000 }).d
  const a = reviewSlide(input(BASE, 0), deps())
  await firstStarted
  // the first call is in flight and holds 2,024 of the 2,500: the second slide must be refused before any call
  const b = await reviewSlide(input(BASE, 1), deps())
  assert.equal(started, 1, 'the second slide made no model call while the first held the reservation')
  assert.equal(b.review.reason, 'budget')
  assert.equal(budget.reserved, 2_024)
  release()
  await a
  assert.equal(budget.reserved, 0)
  assert.ok(budget.tokens <= budget.limits.deckTokens)
})

test('budget: the deck fix-call cap is taken atomically too: two slides racing for the last call, one gets it', async () => {
  const budget = createBudget({ ...DEFAULT_LIMITS, deckFixCalls: 1 })
  const { host } = hostOf(() => report(finding('text_overflow')))
  let started = 0
  let release!: () => void
  const gate = new Promise<void>((r) => (release = r))
  let markStarted!: () => void
  const firstStarted = new Promise<void>((r) => (markStarted = r))
  const fix = async () => (started++, markStarted(), await gate, null)
  const a = reviewSlide(input(BASE, 0), depsOf({ host, budget, fix }).d)
  await firstStarted
  const b = await reviewSlide(input(BASE, 1), depsOf({ host, budget, fix }).d)
  assert.equal(started, 1)
  assert.equal(b.review.reason, 'budget')
  release()
  await a
  assert.equal(budget.fixCalls, 1)
})

test('budget: the tail deadline aborts the model call in flight (the signal the call was given fires) and the slide settles as it was', async () => {
  const timers = fakeTimers()
  const budget = createBudget({ ...DEFAULT_LIMITS, tailMs: 5_000 }, Date.now, timers)
  const { host } = hostOf(() => report(finding('text_overflow')))
  let seen!: AbortSignal
  let markStarted!: () => void
  const started = new Promise<void>((r) => (markStarted = r))
  // a call that never answers and ignores its signal: only the deadline can end this review
  const fix = (_h: string, _f: unknown, sig: AbortSignal) => ((seen = sig), markStarted(), new Promise<never>(() => {}))
  budget.startTail()
  const pending = reviewSlide(input(), depsOf({ host, budget, fix, estimateFixTokens: () => 1_000 }).d)
  await started
  assert.equal(seen.aborted, false)
  assert.equal(timers.pending.length, 1, 'the tail armed one timer, at tailMs')
  assert.equal(timers.pending[0]!.ms, 5_000)
  timers.fire()
  const out = await pending
  assert.equal(seen.aborted, true, 'the call in flight was told to stop')
  assert.equal(out.html, BASE)
  assert.equal(out.review.outcome, 'issues')
  assert.equal(out.review.reason, 'budget')
  assert.equal(budget.reserved, 0, 'the aborted call was settled')
  assert.equal(budget.tokens, 2_024, 'and charged its whole reservation, since no usage came back')
})

test('budget: the tail deadline also ends a render in flight', async () => {
  const timers = fakeTimers()
  const budget = createBudget({ ...DEFAULT_LIMITS, tailMs: 5_000 }, Date.now, timers)
  let markStarted!: () => void
  const started = new Promise<void>((r) => (markStarted = r))
  const host = { available: async () => true, close: async () => {}, render: () => (markStarted(), new Promise<never>(() => {})) } as Loose
  budget.startTail()
  const pending = reviewSlide(input(), depsOf({ host, budget }).d)
  await started
  timers.fire()
  const out = await pending
  assert.equal(out.review.outcome, 'skipped')
  assert.equal(out.review.reason, 'budget')
  assert.equal(out.html, BASE)
})

test('budget: a user cancel in flight is `cancelled`, not `budget`', async () => {
  const ac = new AbortController()
  const { host } = hostOf(() => report(finding('text_overflow')))
  let markStarted!: () => void
  const started = new Promise<void>((r) => (markStarted = r))
  const fix = () => (markStarted(), new Promise<never>(() => {}))
  const pending = reviewSlide(input(), depsOf({ host, fix, signal: ac.signal }).d)
  await started
  ac.abort()
  const out = await pending
  assert.equal(out.review.reason, 'cancelled')
})

function fakeTimers() {
  const pending: Array<{ fn: () => void; ms: number }> = []
  return {
    pending,
    setTimeout: (fn: () => void, ms: number) => (pending.push({ fn, ms }), pending.length as unknown as ReturnType<typeof setTimeout>),
    clearTimeout: () => {},
    fire: () => pending.splice(0).forEach((t) => t.fn()),
  }
}

test('budget limits come from the environment, with safe defaults and a ceiling on every knob', () => {
  assert.deepEqual(budgetFromEnv({}), DEFAULT_LIMITS)
  assert.equal(DEFAULT_LIMITS.maxLintFixes, 2)
  assert.equal(DEFAULT_LIMITS.maxVisionFixes, 1)
  assert.equal(DEFAULT_LIMITS.deckFixCalls, 24)
  assert.equal(DEFAULT_LIMITS.tailMs, 90_000)
  assert.ok(DEFAULT_LIMITS.deckTokens > 0 && Number.isFinite(DEFAULT_LIMITS.deckTokens))
  const tuned = budgetFromEnv({ DECK_REVIEW_FIX_CALLS: '5', DECK_REVIEW_TAIL_MS: '1000', DECK_REVIEW_MAX_TOKENS: '5000' })
  assert.equal(tuned.deckFixCalls, 5)
  assert.equal(tuned.tailMs, 1000)
  assert.equal(tuned.deckTokens, 5000)
  const junk = budgetFromEnv({ DECK_REVIEW_FIX_CALLS: '-3', DECK_REVIEW_TAIL_MS: 'abc', DECK_REVIEW_MAX_TOKENS: '0' })
  assert.deepEqual(junk, DEFAULT_LIMITS, 'junk falls back to the defaults')
  const huge = budgetFromEnv({ DECK_REVIEW_FIX_CALLS: '99999', DECK_REVIEW_TAIL_MS: '99999999' })
  assert.ok(huge.deckFixCalls <= 100 && huge.tailMs <= 600_000, 'an env typo cannot lift the bound without limit')
})

// ---- the vision step --------------------------------------------------------------------------------------------------------------------------------------

test('parseVisionIssues: strict JSON, a fenced reply is tolerated, anything else is null', () => {
  assert.deepEqual(parseVisionIssues('{"issues":[]}'), [])
  const ok = parseVisionIssues('```json\n{"issues":[{"rule":"contrast","severity":"high","where":"logo","description":"claro sobre claro"},{"rule":"crowded","severity":"low"}]}\n```')!
  assert.equal(ok.length, 2)
  assert.equal(ok[0]!.severity, 'high')
  assert.equal(parseVisionIssues('not json'), null)
  assert.equal(parseVisionIssues('{"issues":"x"}'), null)
  assert.deepEqual(parseVisionIssues('{"issues":[{"rule":"made_up","severity":"high"}]}'), [], 'an unknown rule is dropped, not trusted')
})

test('mode lint never calls the vision model; mode full calls it once on a clean slide', async () => {
  let calls = 0
  const vision = async () => (calls++, { issues: [], usage: { prompt_tokens: 10, completion_tokens: 5 } })
  const { host } = hostOf(() => report())
  const a = await reviewSlide(input(), depsOf({ host, vision, mode: 'lint' }).d)
  assert.equal(calls, 0)
  assert.equal(a.review.vision, 'skipped')
  const b = await reviewSlide(input(), depsOf({ host, vision, mode: 'full' }).d)
  assert.equal(calls, 1)
  assert.equal(b.review.vision, 'ok')
  assert.equal(b.review.outcome, 'passed')
})

test('a high vision issue triggers exactly one vision fix; a low one triggers none', async () => {
  let fixes = 0
  const fix = async () => (fixes++, { html: BASE.replace('<h2>', '<h2 data-v="1">'), usage: null })
  const { host } = hostOf(() => report())
  const low = await reviewSlide(input(), depsOf({ host, fix, mode: 'full', vision: async () => ({ issues: [{ rule: 'crowded', severity: 'low' }], usage: null }) }).d)
  assert.equal(fixes, 0)
  assert.equal(low.review.outcome, 'passed')
  await reviewSlide(input(), depsOf({ host, fix, mode: 'full', vision: async () => ({ issues: [{ rule: 'contrast', severity: 'high', where: 'logo' }], usage: null }) }).d)
  assert.equal(fixes, 1, 'one vision fix')
})

test('acceptVisionCandidate (design §4.4): not worse — a lower OR equal score, and no new error rule', () => {
  const cur = report(finding('text_overflow'), finding('misalignment', 'warn')) // 11
  assert.equal(acceptVisionCandidate(cur, report(finding('text_overflow'), finding('misalignment', 'warn'))), true, 'equal score, nothing new: kept')
  assert.equal(acceptVisionCandidate(cur, report(finding('text_overflow'))), true, 'lower')
  assert.equal(acceptVisionCandidate(cur, report(finding('text_overflow'), finding('misalignment', 'warn'), finding('spacing', 'warn'))), false, 'worse')
  assert.equal(acceptVisionCandidate(cur, report(finding('contrast'), finding('misalignment', 'warn'))), false, 'equal score but a NEW error rule')
  assert.equal(acceptVisionCandidate(report(), report()), true, 'a clean slide stays clean')
  assert.equal(acceptVisionCandidate(report(), report(finding('misalignment', 'warn'))), false, 'clean to a warning is worse')
  // lint rounds are unchanged: equal is not better
  assert.equal(acceptCandidate(cur, report(finding('text_overflow'), finding('misalignment', 'warn'))), false)
})

test('a vision fix is kept when it is not worse (equal lint score passes; a lint round with the same score does not)', async () => {
  const VFIX = BASE.replace('<h2>', '<h2 data-v="fix">')
  const vision = async () => ({ issues: [{ rule: 'contrast', severity: 'high' as const, where: 'logo' }], usage: null })
  // lint-clean slide, the vision fix is lint-clean too: kept (the pixels, not the lint, said it was wrong)
  const clean = hostOf(() => report())
  const kept = await reviewSlide(input(), depsOf({ host: clean.host, mode: 'full', vision, fix: async () => ({ html: VFIX, usage: null }) }).d)
  assert.equal(kept.html, VFIX)
  assert.equal(kept.review.vision, 'ok')
  assert.equal(kept.review.outcome, 'fixed')
  // a content guard still decides first: the same fix with a number dropped is refused
  const dropped = VFIX.replace('12%', '')
  const refused = await reviewSlide(input(), depsOf({ host: clean.host, mode: 'full', vision, fix: async () => ({ html: dropped, usage: null }) }).d)
  assert.equal(refused.html, BASE)
  assert.equal(refused.review.outcome, 'issues')
})

test('a vision fix with an equal score but a NEW error rule is rejected; with the same error rule it is kept', async () => {
  const NEWRULE = BASE.replace('<h2>', '<h2 data-v="newrule">')
  const SAME = BASE.replace('<h2>', '<h2 data-v="same">')
  const vision = async () => ({ issues: [{ rule: 'contrast', severity: 'high' as const }], usage: null })
  const run = async (vhtml: string, vreport: Loose) => {
    // the lint rounds (two fix calls, candidates that do not lower the score) come first; the third call is the vision fix
    const { host } = hostOf((h) => (h === vhtml ? vreport : report(finding('text_overflow'))))
    let call = 0
    const fix = async () => ({ html: ++call <= 2 ? BASE.replace('<h2>', `<h2 data-r="${call}">`) : vhtml, usage: null })
    return reviewSlide(input(), depsOf({ host, mode: 'full', vision, fix }).d)
  }
  const rejected = await run(NEWRULE, report(finding('contrast')))
  assert.equal(rejected.html, BASE, 'text_overflow -> contrast is the same score and a new error rule')
  assert.equal(rejected.review.outcome, 'issues')
  const kept = await run(SAME, report(finding('text_overflow')))
  assert.equal(kept.html, SAME, 'the same error rule at the same score is not worse')
})

test('a vision fix that makes the lint worse is dropped, and the slide is flagged', async () => {
  const WORSE = BASE.replace('<h2>', '<h2 data-w="1">')
  const { host } = hostOf((h) => (h === WORSE ? report(finding('text_overflow')) : report()))
  const out = await reviewSlide(input(), depsOf({ host, mode: 'full', fix: async () => ({ html: WORSE, usage: null }), vision: async () => ({ issues: [{ rule: 'contrast', severity: 'high' }], usage: null }) }).d)
  assert.equal(out.html, BASE)
  assert.equal(out.review.outcome, 'issues')
  assert.equal(out.review.vision, 'issues')
})

test('a vision reply that is not valid is `failed` (S11: not a pass, not skipped): the lint result stands', async () => {
  const { host } = hostOf(() => report())
  const out = await reviewSlide(input(), depsOf({ host, mode: 'full', vision: async () => null }).d)
  assert.equal(out.review.vision, 'failed')
  assert.equal(out.review.outcome, 'passed')
})

// ---- degraded paths ---------------------------------------------------------------------------------------------------------------------------------------

test('an unavailable renderer skips the slide (renderer_unavailable) and never throws', async () => {
  const { host } = hostOf(() => report(), { fail: new RenderError('renderer_unavailable') })
  const { d, states } = depsOf({ host, fix: async () => assert.fail('no fix without a render') })
  const out = await reviewSlide(input(), d)
  assert.equal(out.review.outcome, 'skipped')
  assert.equal(out.review.reason, 'renderer_unavailable')
  assert.equal(out.html, BASE)
  assert.deepEqual(states, ['checking', 'skipped'])
})

test('a render that times out skips that slide only, with no reason that blames the renderer being gone', async () => {
  const { host } = hostOf(() => report(), { fail: new RenderError('timeout') })
  const out = await reviewSlide(input(), depsOf({ host }).d)
  assert.equal(out.review.outcome, 'skipped')
  assert.notEqual(out.review.reason, 'renderer_unavailable')
})

test('a cancelled signal skips (cancelled) and makes no further call', async () => {
  const ac = new AbortController()
  ac.abort()
  const { host, calls } = hostOf(() => report(finding('text_overflow')))
  const out = await reviewSlide(input(), depsOf({ host, signal: ac.signal, fix: async () => assert.fail('cancelled') }).d)
  assert.equal(out.review.outcome, 'skipped')
  assert.equal(out.review.reason, 'cancelled')
  assert.equal(calls.length, 0)
})

test('a fix function that throws is a lost round, not a failed deck', async () => {
  const { host } = hostOf(() => report(finding('text_overflow')))
  const out = await reviewSlide(input(), depsOf({ host, fix: async () => { throw new Error('gateway 503') } }).d)
  assert.equal(out.html, BASE)
  assert.equal(out.review.outcome, 'issues')
})

// ---- the summary and the mode -----------------------------------------------------------------------------------------------------------------------------

test('summarizeReviews counts outcomes and the remaining findings by rule, and carries no content', () => {
  const r = (index: number, outcome: string, after: Loose = {}, reason?: string) => ({ index, outcome, before: {}, after, vision: 'skipped', fixCalls: 0, renderMs: 1, ...(reason ? { reason } : {}) })
  const s = summarizeReviews([r(0, 'passed'), r(1, 'fixed'), r(2, 'issues', { text_overflow: 2, contrast: 1 }), r(3, 'issues', { contrast: 1 }), r(4, 'skipped', {}, 'renderer_unavailable')] as Loose, 'full')
  const { rejected, vision, visionReasons, ...counts } = s
  assert.deepEqual(visionReasons, { timeout: 0, http_status: 0, parse: 0, truncated: 0, other: 0 })
  assert.deepEqual(counts, { checked: 4, fixed: 1, issues: 2, skipped: 1, remaining: { text_overflow: 2, contrast: 2 }, mode: 'full' })
  assert.deepEqual(vision, { ok: 0, issues: 0, skipped: 4, failed: 0 })
  assert.ok(Object.values(rejected ?? {}).every((n) => n === 0), 'counts only: every refusal reason at 0')
  assert.deepEqual(Object.keys(s).sort(), ['checked', 'fixed', 'issues', 'mode', 'rejected', 'remaining', 'skipped', 'vision', 'visionReasons'])
})

test('DECK_VISUAL_REVIEW maps to the review mode: off | check (lint) | full', () => {
  assert.equal(reviewModeOf({}), 'off')
  assert.equal(reviewModeOf({ DECK_VISUAL_REVIEW: 'off' }), 'off')
  assert.equal(reviewModeOf({ DECK_VISUAL_REVIEW: 'check' }), 'lint')
  assert.equal(reviewModeOf({ DECK_VISUAL_REVIEW: 'full' }), 'full')
  assert.equal(reviewModeOf({ DECK_VISUAL_REVIEW: 'bogus' }), 'off')
})

// ---- DS images with a srcset or a <picture><source> override (slides T2 QA r3): they ARE the DS asset, a fix may not touch them --------------------------------

test('guards: a srcset on a DS image, or a <source> of the <picture> around it, is part of the asset — kept as it is', () => {
  const ds = '<picture><source srcset="data:image/png;base64,AAAA"><img data-ds-asset-id="logo" srcset="data:image/png;base64,BBBB 1x" alt=""></picture>'
  const before = slide(`<h2>Receita cresceu 12%</h2>${ds}<p>Meta de 2026: R$ 4,5 mi em 3 regiões</p><p>Margem estável e caixa saudável no trimestre</p>`)
  const restyled = before.replace('<h2>', '<h2 style="font-size:30px">')
  assert.equal(checkContent({ before, after: restyled, briefText: '' }).ok, true, 'untouched sources are not a change')
  const droppedSrcset = before.replace(' srcset="data:image/png;base64,BBBB 1x"', '')
  assert.deepEqual(checkContent({ before, after: droppedSrcset, briefText: '' }), { ok: false, reason: 'asset_dropped' })
  const droppedSource = before.replace('<source srcset="data:image/png;base64,AAAA">', '')
  assert.deepEqual(checkContent({ before, after: droppedSource, briefText: '' }), { ok: false, reason: 'asset_dropped' })
  const rewritten = before.replace('BBBB', 'CCCC')
  assert.equal(checkContent({ before, after: rewritten, briefText: '' }).ok, false, 'a rewritten source is neither kept nor allowed')
  const plain = slide('<h2>Receita cresceu 12%</h2><img data-ds-asset-id="logo" alt=""><p>Meta de 2026: R$ 4,5 mi em 3 regiões</p><p>Margem estável e caixa saudável no trimestre</p>')
  const invented = plain.replace('data-ds-asset-id="logo"', 'data-ds-asset-id="logo" srcset="data:image/png;base64,DDDD 1x"')
  assert.deepEqual(checkContent({ before: plain, after: invented, briefText: '' }), { ok: false, reason: 'asset_invented' })
  const inventedSource = plain.replace('<img', '<picture><source srcset="data:image/png;base64,DDDD"><img').replace('alt="">', 'alt=""></picture>')
  assert.deepEqual(checkContent({ before: plain, after: inventedSource, briefText: '' }), { ok: false, reason: 'asset_invented' })
  const remote = before.replace('BBBB 1x', 'https://evil.example/x.png 1x')
  assert.equal(checkContent({ before, after: remote, briefText: '' }).ok, false, 'a remote srcset is refused')
})

test('a fix that rewrites the srcset of a DS image is rejected even though its lint is better; one that keeps it is accepted', async () => {
  const ds = '<img data-ds-asset-id="logo" srcset="data:image/png;base64,BBBB 1x" alt="">'
  const cur = slide(`<h2>Receita cresceu 12%</h2>${ds}<p>Meta de 2026: R$ 4,5 mi em 3 regiões</p><p>Margem estável e caixa saudável no trimestre</p>`)
  const bad = cur.replace('BBBB', 'ZZZZ')
  const good = cur.replace('<h2>', '<h2 style="font-size:30px">')
  const { host, calls } = hostOf((h) => (h === cur ? report(finding('text_overflow')) : report()))
  const refused = await reviewSlide(input(cur), depsOf({ host, fix: async () => ({ html: bad, usage: null }) }).d)
  assert.equal(refused.html, cur)
  assert.ok(!calls.some((c) => c.html === bad), 'not even rendered')
  const kept = await reviewSlide(input(cur), depsOf({ host, fix: async () => ({ html: good, usage: null }) }).d)
  assert.equal(kept.html, good)
})

// ---- the lease outcome and the server-side review ledger ---------------------------------------------------------------------------------------------------

test('leaseOutcomeOf: every finding left, and every slide not checked, keeps the review `incomplete`; only a fully clean review is passed or fixed', () => {
  const sum = (o: Loose) => ({ checked: 3, fixed: 0, issues: 0, skipped: 0, remaining: {}, mode: 'lint', ...o })
  assert.equal(leaseOutcomeOf(sum({})), 'passed')
  assert.equal(leaseOutcomeOf(sum({ fixed: 2 })), 'fixed')
  assert.equal(leaseOutcomeOf(sum({ fixed: 2, issues: 1, remaining: { contrast: 1 } })), 'incomplete', 'a fix elsewhere does not clear an issue')
  assert.equal(leaseOutcomeOf(sum({ remaining: { misalignment: 1 } })), 'incomplete', 'a warning left is a finding left')
  assert.equal(leaseOutcomeOf(sum({ skipped: 1 })), 'incomplete', 'a slide that was not checked')
  assert.equal(leaseOutcomeOf(sum({ checked: 0, skipped: 3 })), 'incomplete', 'a review that checked nothing')
})

test('the review ledger binds a summary to the exact slides it reviewed; attachReviews gives it to that content only and strips anything the model wrote', () => {
  const ledger = createReviewLedger()
  const SUM = { checked: 1, fixed: 1, issues: 0, skipped: 0, remaining: {}, mode: 'lint' } as Loose
  const slides = [slide('<h2>A</h2>'), slide('<h2>B</h2>')]
  ledger.record(slides, SUM)
  const same = { type: 'deck-html', title: 't', slides: [...slides] }
  const edited = { type: 'deck-html', title: 't', slides: [slide('<h2>A</h2>'), slide('<h2>B!</h2>')] }
  const forged = { type: 'deck-html', title: 't', slides: [slide('<h2>other</h2>')], review: { ...SUM, checked: 99 }, reviewSeal: 'f'.repeat(64) }
  const reordered = { type: 'deck-html', title: 't', slides: [slides[1], slides[0]] }
  const other = { type: 'document', title: 'd', markdown: '#', review: SUM }
  const out = attachReviews([same, edited, forged, reordered, other] as Loose, ledger) as Loose[]
  assert.deepEqual(out[0].review, SUM)
  assert.equal(out[1].review, undefined, 'changed content: no review')
  assert.equal(out[2].review, undefined, 'a forged claim is stripped')
  assert.equal(out[2].reviewSeal, undefined)
  assert.equal(out[3].review, undefined, 'the same slides in another order are another deck')
  assert.equal(out[4], other, 'a block that is not a deck is not touched (no deck review is ever attached to it)')
  assert.equal((attachReviews([same] as Loose, createReviewLedger())[0] as Loose).review, undefined, 'another turn\'s ledger knows nothing of it')
})

// ---- T9 chart gate: a slide whose chart region did not render is skipped, never passed -------------------------------------------------------------------

test('a chart region that did not render skips the slide (chart_unrendered) and the deck is incomplete, never passed', async () => {
  const host: Loose = { available: async () => true, close: async () => {}, render: async () => ({ lint: report(), png: Buffer.from('PNG'), charts: { figures: 1, unrendered: 1 }, metrics: { queuedMs: 0, renderMs: 3, requestsBlocked: 0 } }) }
  const { d } = depsOf({ host })
  const r = await reviewSlide(input(), d)
  assert.equal(r.review.outcome, 'skipped')
  assert.equal(r.review.reason, 'chart_unrendered')
  assert.equal(leaseOutcomeOf(summarizeReviews([r.review], 'full')), 'incomplete')
})

test('a chart that rendered is reviewed like any other slide', async () => {
  const host: Loose = { available: async () => true, close: async () => {}, render: async () => ({ lint: report(), png: Buffer.from('PNG'), charts: { figures: 2, unrendered: 0 }, metrics: { queuedMs: 0, renderMs: 3, requestsBlocked: 0 } }) }
  const { d } = depsOf({ host })
  const r = await reviewSlide(input(), d)
  assert.equal(r.review.outcome, 'passed')
})

test('reviewEventOf: the one SSE shape of a per-slide review state; a skip carries its reason, nothing else leaks', () => {
  assert.deepEqual(reviewEventOf(2, 'checking'), { type: 'deck_slide_review', index: 2, state: 'checking', attempt: 0 })
  assert.deepEqual(reviewEventOf(0, 'fixed', { attempt: 1, counts: { text_overflow: 0 } }), { type: 'deck_slide_review', index: 0, state: 'fixed', attempt: 1, counts: { text_overflow: 0 } })
  assert.deepEqual(reviewEventOf(1, 'skipped', { reason: 'chart_unrendered', html: '<p>secret</p>' }), { type: 'deck_slide_review', index: 1, state: 'skipped', attempt: 0, reason: 'chart_unrendered' })
  assert.equal('reason' in reviewEventOf(1, 'skipped', { reason: 42 }), false, 'a non-string reason is dropped')
})

// --- merged from deckReview.qa.test.ts (QA round; kept verbatim, wrapped so its helpers stay scoped) ---
describe('qa', () => {
const section = (body: string) => `<section>${body}</section>`

const lint = (overflow: boolean) => ({
  v: 1,
  stage: { w: 1280, h: 720 },
  findings: overflow ? [{ rule: 'text_overflow', severity: 'error', path: 'section>p', text: 'overflow', box: { x: 0, y: 0, w: 10, h: 10 }, detail: {} }] : [],
  metrics: { textElements: 1, colorDecls: 0, tokenColorDecls: 0, rawColorDecls: 0, foreignFonts: 0, adherence: 1 },
  contrastIncomplete: 0,
  ms: 1,
  work: 1,
})

const waitFor = async (condition: () => boolean, timeoutMs: number) => {
  const deadline = Date.now() + timeoutMs
  while (!condition() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10))
  return condition()
}

test('numeric guard preserves duplicate occurrences, not only distinct values', () => {
  const before = section('<p>Revenue 7</p><p>Margin 7</p><p>Growth 8</p>')
  const after = section('<p>Revenue 7</p><p>Margin 8</p><p>Growth 8</p>')
  assert.notDeepEqual(checkContent({ before, after, briefText: '' }), { ok: true })
})

test('numeric guard preserves the sign of negative values', () => {
  const before = section('<p>Profit -12</p>')
  const after = section('<p>Profit 12</p>')
  assert.notDeepEqual(checkContent({ before, after, briefText: '' }), { ok: true })
})

test('DS image src is immutable even when the asset id and srcset stay unchanged', () => {
  const before = section('<p>Revenue 7</p><img data-ds-asset-id="mark" src="data:image/png;base64,AAAA" alt=""><p>Margin 9</p>')
  const after = before.replace('base64,AAAA', 'base64,BBBB')
  assert.notDeepEqual(checkContent({ before, after, briefText: '' }), { ok: true })
})

test('replacing an existing remote image URL is still a new remote image', () => {
  const before = section('<p>Revenue 7 and margin 9 remain stable</p><img src="https://example.invalid/a.png">')
  const after = before.replace('/a.png', '/b.png')
  assert.notDeepEqual(checkContent({ before, after, briefText: '' }), { ok: true })
})

test('a fix cannot add a script or handler when the original already contains unsafe markup', () => {
  const before = section('<p>Revenue 7 and margin 9 remain stable</p><iframe></iframe>')
  const after = before.replace('</section>', '<img src="data:image/png;base64,AAAA" onerror="alert(1)"></section>')
  assert.notDeepEqual(checkContent({ before, after, briefText: '' }), { ok: true })
})

test('concurrent slide fixes reserve tokens before starting gateway calls', async () => {
  const before = section('<p>Revenue 7 and margin 9 remain stable</p>')
  const candidate = before.replace('<section>', '<section data-fixed>')
  const budget = createBudget({ ...DEFAULT_LIMITS, maxLintFixes: 1, maxVisionFixes: 0, deckFixCalls: 2, tailMs: 1000, deckTokens: 100 })
  const host = { render: async (html: string) => ({ lint: lint(!html.includes('data-fixed')), metrics: { renderMs: 1 } }) } as never
  let fixCalls = 0
  let releaseBoth!: () => void
  const bothFixes = new Promise<void>((resolve) => { releaseBoth = resolve })
  const deps = {
    host,
    budget,
    signal: new AbortController().signal,
    mode: 'lint' as const,
    vision: null,
    emit: () => {},
    fix: async () => {
      fixCalls++
      if (fixCalls === 2) releaseBoth()
      await bothFixes
      return { html: candidate, usage: { prompt_tokens: 60, completion_tokens: 0 } }
    },
  }
  await Promise.all([0, 1].map((index) => reviewSlide({ html: before, brief: {}, index }, deps)))
  assert.ok(budget.tokens <= budget.limits.deckTokens, `spent ${budget.tokens} tokens against a ${budget.limits.deckTokens} cap`)
})

test('missing gateway usage fails closed instead of leaving token budget untouched', () => {
  const budget = createBudget({ ...DEFAULT_LIMITS, deckTokens: 1 })
  budget.spend(null)
  assert.equal(budget.canCall(), false, 'an unmetered model call must not authorize more calls')
})

test('tail deadline settles an in-flight fix instead of waiting without a bound', async () => {
  const before = section('<p>Revenue 7 and margin 9 remain stable</p>')
  const candidate = before.replace('<section>', '<section data-fixed>')
  const budget = createBudget({ ...DEFAULT_LIMITS, maxLintFixes: 1, deckFixCalls: 1, tailMs: 25 })
  budget.startTail()
  const host = { render: async (html: string) => ({ lint: lint(!html.includes('data-fixed')), metrics: { renderMs: 1 } }) } as never
  let releaseFix!: () => void
  let markFixStarted!: () => void
  const started = new Promise<void>((resolve) => { markFixStarted = resolve })
  const fixResponse = new Promise<{ html: string; usage: null }>((resolve) => { releaseFix = () => resolve({ html: candidate, usage: null }) })
  let settled = false
  const pending = reviewSlide({ html: before, brief: {}, index: 0 }, {
    host,
    budget,
    signal: new AbortController().signal,
    mode: 'lint',
    vision: null,
    emit: () => {},
    fix: async () => { markFixStarted(); return fixResponse },
  }).finally(() => { settled = true })
  await started
  const settledByDeadline = await waitFor(() => settled, 150)
  releaseFix()
  await pending
  assert.equal(settledByDeadline, true, 'in-flight review must settle when the configured wall-time tail expires')
})
})

// --- merged from deckReview.r2.qa.test.ts (QA round; kept verbatim, wrapped so its helpers stay scoped) ---
describe('r2.qa', () => {
const cleanReport = {
  v: 1,
  stage: { w: 1280, h: 720 },
  findings: [],
  metrics: { textElements: 1, colorDecls: 0, tokenColorDecls: 0, rawColorDecls: 0, foreignFonts: 0, adherence: 1 },
  contrastIncomplete: 0,
  ms: 1,
  work: 1,
}

test('vision can keep a visually improved candidate when its lint score stays equal', async () => {
  const original = '<section><h2>Revenue 7</h2><p>Margin 9 remains stable</p></section>'
  const candidate = '<section><h2 style="color:#fff;background:#111">Revenue 7</h2><p>Margin 9 remains stable</p></section>'
  const output = await reviewSlide(
    { html: original, brief: {}, index: 0 },
    {
      host: { render: async () => ({ lint: cleanReport, png: Buffer.from('PNG'), metrics: { renderMs: 1 } }) } as never,
      budget: createBudget(DEFAULT_LIMITS),
      signal: new AbortController().signal,
      mode: 'full',
      vision: async () => ({ issues: [{ rule: 'contrast', severity: 'high', where: 'heading' }] }),
      fix: async () => ({ html: candidate, usage: null }),
      emit: () => {},
    },
  )
  assert.equal(output.html, candidate)
  assert.equal(output.review.vision, 'ok')
})

// D131: a truly absolute ceiling is impossible (the provider counts the input). The contract: the real usage is always recorded (never under-reported); once
// spent plus reserved reaches the cap no call is admitted; the only overshoot is the input-estimate error of the call itself.
test('actual usage above the estimate is recorded in full; the overshoot is the call\'s own input-estimate error, and nothing more is admitted', () => {
  const budget = createBudget({ ...DEFAULT_LIMITS, deckTokens: 100 })
  const reservation = budget.reserve({ kind: 'fix', inputTokens: 80, minOutput: 10, maxOutput: 20 })
  assert.ok(reservation)
  assert.equal(reservation.reserved, 100)
  assert.equal(budget.reserve({ kind: 'fix', inputTokens: 1, minOutput: 1, maxOutput: 1 }), null, 'the reservation holds the whole cap: nothing else is admitted meanwhile')
  budget.settle(reservation, { prompt_tokens: 101, completion_tokens: 0 })
  assert.equal(budget.tokens, 101, 'the real usage is recorded, never clamped to the cap')
  assert.ok(budget.tokens - budget.limits.deckTokens <= 101 - 80, 'the overshoot is at most the input-estimate error (actual input 101 vs the 80 estimated)')
  assert.equal(budget.reserved, 0)
  assert.equal(budget.canCall(), false, 'spent is past the cap: no further call')
  assert.equal(budget.reserve({ kind: 'fix', inputTokens: 1, minOutput: 1, maxOutput: 1 }), null)
  assert.equal(budget.reserve({ kind: 'vision', inputTokens: 1, minOutput: 1, maxOutput: 1 }), null)
})

test('usage with either side absent is partial: the whole reservation is charged, both ways round', () => {
  for (const usage of [{ prompt_tokens: 10 }, { completion_tokens: 10 }, { input_tokens: 10 }, { output_tokens: 10 }, {}, null, undefined]) {
    const budget = createBudget({ ...DEFAULT_LIMITS, deckTokens: 100 })
    const reservation = budget.reserve({ kind: 'fix', inputTokens: 10, minOutput: 5, maxOutput: 20 })!
    budget.settle(reservation, usage as never)
    assert.equal(budget.tokens, reservation.reserved, JSON.stringify(usage))
  }
  const ok = createBudget({ ...DEFAULT_LIMITS, deckTokens: 100 })
  const r = ok.reserve({ kind: 'fix', inputTokens: 10, minOutput: 5, maxOutput: 20 })!
  ok.settle(r, { prompt_tokens: 12, completion_tokens: 7 })
  assert.equal(ok.tokens, 19, 'whole usage (both sides): the real total')
  const alt = createBudget({ ...DEFAULT_LIMITS, deckTokens: 100 })
  const r2 = alt.reserve({ kind: 'fix', inputTokens: 10, minOutput: 5, maxOutput: 20 })!
  alt.settle(r2, { input_tokens: 12, output_tokens: 7 })
  assert.equal(alt.tokens, 19, 'the anthropic-style keys are whole usage too')
})

test('partial token usage fails closed and charges the whole reservation', () => {
  const budget = createBudget({ ...DEFAULT_LIMITS, deckTokens: 100 })
  const reservation = budget.reserve({ kind: 'fix', inputTokens: 10, minOutput: 5, maxOutput: 20 })
  assert.ok(reservation)
  budget.settle(reservation, { prompt_tokens: 10 })
  assert.equal(budget.tokens, reservation.reserved)
})
})

// --- merged from deckReview.r2.telemetry.qa.test.ts (QA round; kept verbatim, wrapped so its helpers stay scoped) ---
describe('r2.telemetry.qa', () => {
test('a clean budget stop is not reported as a skipped slide', async () => {
  const exporter = new InMemorySpanExporter()
  const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
  trace.disable()
  trace.setGlobalTracerProvider(provider)
  const previousGetHost = reviewDeps.getHost
  reviewDeps.getHost = async () => ({
    available: async () => true,
    close: async () => {},
    render: async () => ({ lint: { findings: [] }, png: Buffer.from('png'), metrics: { renderMs: 1 } }),
  }) as never

  try {
    const reviewer = await createDeckReviewer({
      token: 'unused',
      model: 'databricks-claude-haiku-5-5',
      env: { DECK_VISUAL_REVIEW: 'full', DECK_REVIEW_MAX_TOKENS: '1' },
    })
    assert.ok(reviewer)
    const result = await reviewer.reviewSlide('<section class="slide"><p>clean</p></section>', { kind: 'content' }, 0, () => {})
    reviewer.summary()

    assert.equal(result.review.outcome, 'passed')
    await provider.forceFlush()
    const span = exporter.getFinishedSpans().find((item) => item.name === 'deck_review')
    assert.ok(span)
    assert.equal(span.attributes.skipped, 0)
    assert.equal(span.attributes.skipped_reason, undefined)
  } finally {
    reviewDeps.getHost = previousGetHost
    trace.disable()
  }
})
})
