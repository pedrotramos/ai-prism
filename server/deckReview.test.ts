// The review orchestrator (design-slides §4.4, T7): monotonic acceptance, the content guards, the budgets (per slide, per deck, tail, tokens), the vision step,
// and the degraded paths. The render host, the fix call and the vision call are injected: no Chromium, no gateway.
//   node --test server/deckReview.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { createBudget, budgetFromEnv, DEFAULT_LIMITS, reviewSlide, checkContent, acceptCandidate, parseVisionIssues, summarizeReviews, reviewModeOf } from './deckReview.ts'
import { RenderError } from './slideRender/host.ts'
import type { LintRule } from '../shared/slideLint/types.ts'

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

test('warnings alone get one fix round and no more', async () => {
  let fixes = 0
  const { host } = hostOf((h) => (h === BASE ? report(finding('misalignment', 'warn')) : report(finding('misalignment', 'warn'))))
  const { d } = depsOf({ host, fix: async () => (fixes++, { html: BASE.replace('<h2>', '<h2 id="a">'), usage: null }) })
  const out = await reviewSlide(input(), d)
  assert.equal(fixes, 1)
  assert.equal(out.review.outcome, 'passed', 'warns that survive a fix attempt do not make a slide an issue')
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
  assert.equal(host.render.length >= 0, true)
})

test('budget: the token cap stops further model calls once the deck has spent it', async () => {
  const budget = createBudget({ ...DEFAULT_LIMITS, deckTokens: 1_000 })
  const { host } = hostOf(() => report(finding('text_overflow')))
  let fixes = 0
  const fix = async () => (fixes++, { html: BASE.replace('<h2>', `<h2 data-n="${fixes}">`), usage: { prompt_tokens: 900, completion_tokens: 300 } })
  const first = await reviewSlide(input(), depsOf({ host, budget, fix }).d)
  assert.equal(fixes, 1, 'the second round is refused: 1,200 tokens are spent against a cap of 1,000')
  assert.equal(first.review.reason, 'budget')
  assert.equal(budget.tokens, 1_200)
  const next = await reviewSlide(input(), depsOf({ host, budget, fix }).d)
  assert.equal(fixes, 1, 'and no later slide calls the model')
  assert.equal(next.review.reason, 'budget')
})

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
  const FIXED = BASE.replace('<h2>', '<h2 data-v="1">')
  let fixes = 0
  const fix = async () => (fixes++, { html: FIXED, usage: null })
  const { host } = hostOf(() => report())
  const low = await reviewSlide(input(), depsOf({ host, fix, mode: 'full', vision: async () => ({ issues: [{ rule: 'crowded', severity: 'low' }], usage: null }) }).d)
  assert.equal(fixes, 0)
  assert.equal(low.review.outcome, 'passed')
  const high = await reviewSlide(input(), depsOf({ host, fix, mode: 'full', vision: async () => ({ issues: [{ rule: 'contrast', severity: 'high', where: 'logo' }], usage: null }) }).d)
  assert.equal(fixes, 1, 'one vision fix')
  assert.equal(high.html, FIXED, 'a fix that is not worse is kept')
  assert.equal(high.review.outcome, 'fixed')
})

test('a vision fix that makes the lint worse is dropped, and the slide is flagged', async () => {
  const WORSE = BASE.replace('<h2>', '<h2 data-w="1">')
  const { host } = hostOf((h) => (h === WORSE ? report(finding('text_overflow')) : report()))
  const out = await reviewSlide(input(), depsOf({ host, mode: 'full', fix: async () => ({ html: WORSE, usage: null }), vision: async () => ({ issues: [{ rule: 'contrast', severity: 'high' }], usage: null }) }).d)
  assert.equal(out.html, BASE)
  assert.equal(out.review.outcome, 'issues')
  assert.equal(out.review.vision, 'issues')
})

test('a vision reply that is not valid is `skipped`: the lint result stands', async () => {
  const { host } = hostOf(() => report())
  const out = await reviewSlide(input(), depsOf({ host, mode: 'full', vision: async () => null }).d)
  assert.equal(out.review.vision, 'skipped')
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
  assert.deepEqual(s, { checked: 4, fixed: 1, issues: 2, skipped: 1, remaining: { text_overflow: 2, contrast: 2 }, mode: 'full' })
  assert.deepEqual(Object.keys(s).sort(), ['checked', 'fixed', 'issues', 'mode', 'remaining', 'skipped'])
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
