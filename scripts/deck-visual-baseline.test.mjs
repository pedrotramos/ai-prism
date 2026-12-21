// The measure/report logic of the deck baseline harness (design-slides §7.2): pure functions, no browser,
// no gateway. The generate step and the Playwright render are exercised by the real run.
//   node --test scripts/deck-visual-baseline.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  slideMetrics, deckMetrics, setStats, isFallbackSlide, collectTurn, estimateCostUsd, BudgetGuard,
  precisionOf, pickLabelSample, renderReport, hashDs, METRIC_KEYS, reviewOutcomeOf, compareSets,
  absoluteTargets, loadFitHook, tier1Of, pptxRasterSample, pptxSampleMissing, benchmarkCapUsd, reviewIncompleteCauses, DEFAULT_CAP_USD, parseBudget, TurnMeter, TURN_BOUND_USD, MODEL_LIMITS, CapGate,
} from './deck-visual-baseline.mjs'

const root = dirname(fileURLToPath(import.meta.url))
const spawnSyncNode = (args) => spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 240000 })
const finding = (rule, severity = 'error') => ({ rule, severity, path: 'section>div', box: { x: 0, y: 0, w: 1, h: 1 }, detail: {} })
const report = (findings, metrics = {}, contrastIncomplete = 0) => ({
  v: 1, stage: { w: 1280, h: 720 }, findings, contrastIncomplete, ms: 1, work: 1,
  metrics: { textElements: 4, colorDecls: 10, tokenColorDecls: 6, rawColorDecls: 4, foreignFonts: 0, adherence: 0.6, ...metrics },
})

test('slideMetrics buckets the findings the way §7.2 names them', () => {
  const m = slideMetrics(report([
    finding('text_overflow'), finding('out_of_bounds'), finding('misalignment', 'warn'), finding('spacing', 'warn'),
    finding('text_overlap'), finding('contrast'), finding('contrast'), finding('font_fallback', 'warn'), finding('broken_asset'), finding('empty_slide'),
  ], {}, 3))
  assert.equal(m.overflow, 2, 'text_overflow + out_of_bounds')
  assert.equal(m.misalignment, 2, 'misalignment + spacing')
  assert.equal(m.overlap, 1)
  assert.equal(m.contrast, 2, 'contrast violations')
  assert.equal(m.contrastIncomplete, 3, 'incomplete is counted apart')
  assert.equal(m.fontFallback, 1)
  assert.equal(m.brokenAssets, 1)
  assert.equal(m.errors, 7)
  assert.equal(m.warns, 3)
})

test('slideMetrics excludes decorative out_of_bounds warnings from overflow', () => {
  const m = slideMetrics(report([finding('out_of_bounds', 'warn')]))
  assert.equal(m.overflow, 0, 'decorative asset bleed is not text overflow')
  assert.equal(m.warns, 1)
})

test('slideMetrics of a clean slide is all zeros and carries the colour counts', () => {
  const m = slideMetrics(report([]))
  for (const k of METRIC_KEYS) assert.equal(m[k], 0, k)
  assert.equal(m.colorDecls, 10)
  assert.equal(m.tokenColorDecls, 6)
})

test('isFallbackSlide recognises the engine last-resort slide and nothing else', () => {
  const fb = '<section class="slide" style="display:flex;flex-direction:column;gap:.6em;padding:56px 72px;font-family:var(--font-body);color:var(--primary);background:var(--background)"><h2 class="title">X</h2></section>'
  assert.equal(isFallbackSlide(fb), true)
  assert.equal(isFallbackSlide(fb.replace('gap:.6em;', 'gap: .6em; ')), true)
  assert.equal(isFallbackSlide('<section class="slide" style="padding:40px"><h1>Real</h1></section>'), false)
  assert.equal(isFallbackSlide(''), false)
})

test('deckMetrics sums the slides, counts fallbacks and weights adherence by colour declarations', () => {
  const slides = [
    { html: '<section class="slide" style="padding:1px"></section>', m: slideMetrics(report([finding('text_overflow')], { colorDecls: 10, tokenColorDecls: 10 })) },
    { html: '<section class="slide" style="display:flex;flex-direction:column;gap:.6em;padding:56px 72px;font-family:var(--font-body)"></section>', m: slideMetrics(report([], { colorDecls: 30, tokenColorDecls: 0 })) },
  ]
  const d = deckMetrics(slides, { expectedSlides: 3, timings: { firstVisibleMs: 1800, totalMs: 40000 }, usage: { prompt_tokens: 1000, completion_tokens: 500 } })
  assert.equal(d.slides, 2)
  assert.equal(d.overflow, 1)
  assert.equal(d.errors, 1)
  assert.equal(d.fallbackSlides, 1)
  assert.equal(d.missingSlides, 1, 'the deck came back one slide short of the brief')
  assert.equal(d.adherence, 10 / 40, 'sum(token) / sum(colour declarations), not a mean of ratios')
  assert.equal(d.firstVisibleMs, 1800)
  assert.equal(d.totalMs, 40000)
  assert.equal(d.promptTokens, 1000)
  assert.equal(d.completionTokens, 500)
  assert.equal(d.zeroErrors, false)
})

test('deckMetrics: a deck with no colour declarations has adherence 1 and zero errors when clean', () => {
  const d = deckMetrics([{ html: '', m: slideMetrics(report([], { colorDecls: 0, tokenColorDecls: 0 })) }], { expectedSlides: 1 })
  assert.equal(d.adherence, 1)
  assert.equal(d.zeroErrors, true)
  assert.equal(d.firstVisibleMs, null)
})

test('setStats: mean, median, p95 and the share of decks at zero, per metric', () => {
  const decks = [0, 0, 2, 4].map((overflow) => ({ overflow, errors: overflow, zeroErrors: overflow === 0, adherence: 1 }))
  const s = setStats(decks, ['overflow', 'adherence'])
  assert.equal(s.decks, 4)
  assert.equal(s.overflow.mean, 1.5)
  assert.equal(s.overflow.median, 1)
  assert.equal(s.overflow.pctZero, 50)
  assert.equal(s.overflow.p95, 4)
  assert.equal(s.adherence.mean, 1)
  assert.equal(s.pctZeroErrors, 50)
})

test('setStats ignores null values (a metric a deck could not measure) and survives an empty set', () => {
  const s = setStats([{ firstVisibleMs: null, errors: 0, zeroErrors: true }, { firstVisibleMs: 3000, errors: 0, zeroErrors: true }], ['firstVisibleMs'])
  assert.equal(s.firstVisibleMs.mean, 3000)
  assert.equal(s.firstVisibleMs.n, 1)
  const e = setStats([], ['overflow'])
  assert.equal(e.decks, 0)
  assert.equal(e.overflow.mean, null)
  assert.equal(e.pctZeroErrors, null)
})

test('collectTurn reads a deck turn: slides, usage, first-visible and total time, no deck-questions', () => {
  const ev = (t, event) => ({ t, event })
  const turn = collectTurn([
    ev(10, { type: 'meta', sessionId: 5 }),
    ev(900, { type: 'deck_stream_start', title: 'T', total: 2 }),
    ev(2100, { type: 'deck_slide_delta', index: 0, chunk: '<section>' }),
    ev(2500, { type: 'deck_slide_delta', index: 0, chunk: 'x' }),
    ev(5000, { type: 'deck_slide', index: 0, html: '<section>a</section>' }),
    ev(9000, { type: 'deck_slide', index: 1, html: '<section>b</section>' }),
    ev(9500, { type: 'blocks', blocks: [{ type: 'deck-html', title: 'T', slides: ['<section>a</section>', '<section>b</section>'] }] }),
    ev(9600, { type: 'usage', usage: { prompt_tokens: 100, completion_tokens: 40 } }),
    ev(9700, { type: 'done' }),
  ])
  assert.equal(turn.sessionId, 5)
  assert.equal(turn.kind, 'deck')
  assert.deepEqual(turn.slides, ['<section>a</section>', '<section>b</section>'])
  assert.equal(turn.title, 'T')
  assert.equal(turn.firstVisibleMs, 2100, 'the first paintable delta, not the stream start')
  assert.equal(turn.totalMs, 9700)
  assert.deepEqual(turn.usage, { prompt_tokens: 100, completion_tokens: 40 })
  assert.equal(turn.error, null)
})

test('collectTurn: a deck-questions answer is its own kind, an error event is kept, deck_slide events backfill missing blocks', () => {
  const q = collectTurn([{ t: 5, event: { type: 'blocks', blocks: [{ type: 'deck-questions', questions: [] }] } }, { t: 6, event: { type: 'done' } }])
  assert.equal(q.kind, 'questions')
  assert.deepEqual(q.slides, [])
  const err = collectTurn([{ t: 5, event: { type: 'error', error: 'boom' } }, { t: 6, event: { type: 'done' } }])
  assert.equal(err.error, 'boom')
  assert.equal(err.kind, 'none')
  const live = collectTurn([
    { t: 1, event: { type: 'deck_slide', index: 1, html: '<section>b</section>' } },
    { t: 2, event: { type: 'deck_slide', index: 0, html: '<section>a</section>' } },
    { t: 3, event: { type: 'done' } },
  ])
  assert.equal(live.kind, 'deck')
  assert.deepEqual(live.slides, ['<section>a</section>', '<section>b</section>'], 'no blocks event: the live slides, in index order')
})

test('estimateCostUsd prices tokens per million and the guard stops BEFORE crossing the cap', () => {
  const price = { inPerM: 2, outPerM: 10 }
  assert.equal(estimateCostUsd({ prompt_tokens: 1_000_000, completion_tokens: 100_000 }, price), 3)
  assert.equal(estimateCostUsd(null, price), 0)
  const g = new BudgetGuard({ capUsd: 10, safety: 1.0 })
  g.add(4)
  assert.equal(g.canStart(3), true)
  assert.equal(g.canStart(6.5), false, 'spent 4 + a deck expected to cost 6.5 would cross the cap')
  g.add(5, 3) // settles the 3 reserved by the canStart(3) above
  assert.equal(g.spent, 9)
  assert.equal(g.canStart(0.5), true)
  assert.equal(g.canStart(1.5), false)
})

test('BudgetGuard.expected: the worst deck seen so far, with the safety margin, defaulting before any deck', () => {
  const g = new BudgetGuard({ capUsd: 100, safety: 1.5, firstDeckUsd: 2 })
  assert.equal(g.expected(), 3, 'before the first deck: the default times the margin')
  g.add(0.8)
  g.add(1.2)
  assert.ok(Math.abs(g.expected() - 1.8) < 1e-9, 'worst deck 1.2 × 1.5')
})

test('BudgetGuard reserves capacity for concurrent in-flight decks', () => {
  const g = new BudgetGuard({ capUsd: 5, safety: 1, firstDeckUsd: 3 })
  const starts = [g.canStart(), g.canStart()]
  assert.deepEqual(starts, [true, false], 'only one $3 deck can be in flight under a $5 cap')
})

test('precisionOf: correct findings over labelled findings, with the wrong ones listed', () => {
  const labels = [
    { slide: 'a/0', findings: [{ rule: 'text_overflow', verdict: 'tp' }, { rule: 'misalignment', verdict: 'fp', note: 'intentional offset' }] },
    { slide: 'a/1', findings: [{ rule: 'contrast', verdict: 'tp' }] },
    { slide: 'b/0', findings: [] },
  ]
  const p = precisionOf(labels)
  assert.equal(p.slides, 3)
  assert.equal(p.findings, 3)
  assert.equal(p.tp, 2)
  assert.equal(p.fp, 1)
  assert.equal(p.precision, 2 / 3)
  assert.deepEqual(p.wrong.map((w) => [w.slide, w.rule, w.note]), [['a/0', 'misalignment', 'intentional offset']])
  assert.deepEqual(p.byRule.text_overflow, { tp: 1, fp: 0 })
  assert.equal(precisionOf([]).precision, null)
})

test('precisionOf refuses a finding nobody judged', () => {
  assert.throws(() => precisionOf([{ slide: 'a/0', findings: [{ rule: 'contrast' }] }]), /unlabelled/)
})

test('pickLabelSample: deterministic for a seed, only slides with findings, spread across DS and decks', () => {
  const slides = []
  for (const ds of ['ref', 'ctl']) for (let d = 0; d < 6; d++) for (let s = 0; s < 5; s++) slides.push({ ds, deck: `${ds}-${d}`, index: s, findings: s ? 1 + s : 0 })
  const a = pickLabelSample(slides, 30, 7)
  const b = pickLabelSample(slides, 30, 7)
  assert.deepEqual(a.map((x) => `${x.deck}/${x.index}`), b.map((x) => `${x.deck}/${x.index}`))
  assert.equal(a.length, 30)
  assert.ok(a.every((x) => x.findings > 0))
  assert.equal(a.filter((x) => x.ds === 'ref').length, 15, 'half per DS')
  assert.equal(new Set(a.map((x) => x.deck)).size, 12, 'every deck contributes')
  const c = pickLabelSample(slides, 30, 8)
  assert.notDeepEqual(a.map((x) => `${x.deck}/${x.index}`), c.map((x) => `${x.deck}/${x.index}`))
  assert.equal(pickLabelSample(slides.slice(0, 4), 30, 1).length, 3, 'fewer candidates than asked: all of them')
})

test('hashDs is stable across key order and changes with the content', () => {
  const a = hashDs({ name: 'x', palette: [{ varName: '--a', value: '#fff' }], primaryColor: '#000' })
  const b = hashDs({ primaryColor: '#000', palette: [{ value: '#fff', varName: '--a' }], name: 'x' })
  assert.equal(a, b)
  assert.notEqual(a, hashDs({ name: 'x', palette: [{ varName: '--a', value: '#fff' }], primaryColor: '#001' }))
  assert.match(a, /^[0-9a-f]{16}$/)
})

test('renderReport: headline numbers per DS, tokens and cost, precision and the contact-sheet notes', () => {
  const mk = (overflow) => ({ id: 'p-1', run: 1, ds: 'ref', overflow, misalignment: 0, overlap: 0, contrast: 0, contrastIncomplete: 0, fontFallback: 0, brokenAssets: 0, fallbackSlides: 0, errors: overflow, zeroErrors: overflow === 0, adherence: 0.5, firstVisibleMs: 2000, totalMs: 30000, promptTokens: 1000, completionTokens: 2000, slides: 4, missingSlides: 0 })
  const md = renderReport({
    doc: 'legacy', model: 'databricks-claude-sonnet-5-5', generatedAt: '2026-12-08',
    sets: { ref: { dsHash: 'abc', decks: [mk(0), mk(3)] }, ctl: { dsHash: 'def', decks: [mk(1)] } },
    cost: { usd: 12.5, estimatedUsd: 11, capUsd: 100, promptTokens: 3000, completionTokens: 6000 },
    precision: precisionOf([{ slide: 'a/0', findings: [{ rule: 'text_overflow', verdict: 'tp' }] }]),
    contactSheetNotes: 'Looked at every sheet.',
  })
  assert.match(md, /# Deck visual baseline/)
  assert.match(md, /--doc legacy/)
  assert.match(md, /ref.*abc/s)
  assert.match(md, /ctl.*def/s)
  assert.match(md, /12\.50/)
  assert.match(md, /precision.*100\.0%/i)
  assert.match(md, /Looked at every sheet\./)
  assert.match(md, /Timing caveats.*proxy/s)
  assert.match(md, /50\.0%/, 'share of decks with zero errors for ref')
})

test('renderReport labels the v2 measurement as AFTER and carries the comparison it is given', () => {
  const md = renderReport({
    doc: 'v2', model: 'databricks-claude-sonnet-5-5', generatedAt: '2026-12-11',
    sets: { ctl: { dsHash: 'abc', decks: [{ id: 'p-1', run: 1, slides: 1, overflow: 0, misalignment: 0, overlap: 0, contrast: 0, contrastIncomplete: 0, fontFallback: 0, brokenAssets: 0, fallbackSlides: 0, missingSlides: 0, errors: 0, zeroErrors: true, adherence: 1, firstVisibleMs: 1000, totalMs: 1000, promptTokens: 1, completionTokens: 1 }] } },
  })
  assert.match(md, /^# Deck visual baseline \(AFTER\)$/m)
  assert.match(renderReport({ doc: 'legacy', model: 'm', generatedAt: 'x', sets: {} }), /^# Deck visual baseline \(BEFORE\)$/m)
  assert.match(renderReport({ doc: 'v2', model: 'm', generatedAt: 'x', sets: {}, comparison: '## BEFORE vs AFTER targets' }), /## BEFORE vs AFTER targets/)
})

test('the committed fixtures: 14 prompts (10 original + 4 synthetic data-heavy), unique ids, every brief says not to ask questions', () => {
  const prompts = JSON.parse(readFileSync(fileURLToPath(new URL('./fixtures/deck-baseline/prompts.json', import.meta.url)), 'utf8'))
  assert.equal(prompts.length, 14)
  const orig = prompts.filter((p) => !p.synthetic)
  const by = (l) => orig.filter((p) => p.lang === l).length
  assert.deepEqual([by('pt'), by('en'), by('es')], [6, 2, 2])
  assert.equal(new Set(prompts.map((p) => p.id)).size, 14)
  assert.ok(prompts.some((p) => p.slides === 12))
  for (const p of prompts) assert.ok(p.prompt.length > 200 && Number.isInteger(p.slides), p.id)
  const covered = new Set(prompts.flatMap((p) => p.covers))
  for (const c of ['cover', 'closing', 'kpi-band', 'cards-3', 'comparison-matrix', 'timeline', 'bar-chart', 'architecture-flow', 'dense-text', 'data-table', 'long-headlines']) assert.ok(covered.has(c), `covers ${c}`)
})

test('the golden subset: one frozen ref deck per prompt, each with slides and a DS hash', () => {
  const dir = fileURLToPath(new URL('./fixtures/deck-baseline/golden/', import.meta.url))
  // the 4 data-heavy synthetic prompts (F5a) have no frozen deck: the golden subset stays the original 10
  const prompts = JSON.parse(readFileSync(fileURLToPath(new URL('./fixtures/deck-baseline/prompts.json', import.meta.url)), 'utf8')).filter((p) => !p.synthetic)
  assert.equal(prompts.length, 10)
  for (const p of prompts) {
    const d = JSON.parse(readFileSync(`${dir}${p.id}-r1.json`, 'utf8'))
    assert.equal(d.id, p.id)
    assert.equal(d.kind, 'deck')
    assert.equal(d.slides.length, p.slides, `${p.id} came back with the slides the brief asked for`)
    assert.match(d.dsHash, /^[0-9a-f]{16}$/)
  }
})

test('generate retains session and usage for a partial SSE stream', async () => {
  const temp = mkdtempSync(join(tmpdir(), 'deck-baseline-partial-'))
  const output = join(temp, 'out')
  const qaOut = join(output, 'qa')
  const bin = join(temp, 'bin')
  const root = dirname(fileURLToPath(import.meta.url))
  const template = { name: 'baseline-qa', headingFont: 'Georgia', bodyFont: 'Georgia', fontAssets: [] }
  mkdirSync(qaOut, { recursive: true })
  mkdirSync(bin)
  writeFileSync(join(qaOut, 'template.json'), JSON.stringify(template))
  const mockCli = join(bin, 'databricks')
  writeFileSync(mockCli, '#!/bin/sh\nprintf \'{"access_token":"qa-test-only"}\\n\'\n')
  chmodSync(mockCli, 0o755)
  const server = createServer((req, res) => {
    req.resume()
    res.setHeader('content-type', 'application/json')
    if (req.method === 'GET' && req.url === '/api/deck-templates') {
      res.end(JSON.stringify({ templates: [{ id: 'template-id', name: 'baseline-qa' }] }))
    } else if (req.method === 'POST' && req.url === '/api/deck-templates/template-id/select') {
      res.end('{}')
    } else if (req.method === 'POST' && req.url === '/api/chat') {
      res.setHeader('content-type', 'text/event-stream')
      res.writeHead(200)
      res.write(`data: ${JSON.stringify({ type: 'meta', sessionId: 777 })}\n\n`, () => {
        res.write(`data: ${JSON.stringify({ type: 'usage', usage: { prompt_tokens: 1000000, completion_tokens: 100000 } })}\n\n`, () => {
          res.destroy(new Error('QA-only simulated disconnect'))
        })
      })
    } else {
      res.writeHead(404)
      res.end('{}')
    }
  })
  let child
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    child = spawn(process.execPath, [join(root, 'deck-visual-baseline.mjs'), 'generate', '--server', `http://127.0.0.1:${address.port}`, '--ds-dir', join(root, 'fixtures/deck-baseline/control-ds'), '--ds', 'qa', '--out', output, '--runs', '1', '--only', 'pt-kpi-cover', '--budget', '100', '--concurrency', '1', '--profile', 'qa-mock', '--email', 'baseline@local.test'], {
      cwd: root,
      env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH || ''}`, PGHOST: '127.0.0.1', PGPORT: '1', PGCONNECT_TIMEOUT: '250' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stderr = ''
    child.stderr.setEncoding('utf8').on('data', (part) => { stderr += part })
    const timer = setTimeout(() => child.kill('SIGTERM'), 10000)
    const [code] = await once(child, 'close')
    clearTimeout(timer)
    assert.equal(code, 0, stderr)
    const deck = JSON.parse(readFileSync(join(qaOut, 'pt-kpi-cover-r1.json'), 'utf8'))
    const costs = JSON.parse(readFileSync(join(output, 'cost.json'), 'utf8'))
    assert.equal(deck.sessionId, 777, 'preserve the session id from the partial stream for ledger lookup')
    assert.equal(costs.decks['qa/pt-kpi-cover-r1'].usd, 3, 'preserve usage from the partial stream for the cap')
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) { child.kill('SIGTERM'); await once(child, 'close') }
    if (server.listening) await new Promise((resolve) => server.close(resolve))
    rmSync(temp, { recursive: true, force: true })
  }
})

test('generate stops spending at the hard budget cap when a single deck exceeds its reservation', async () => {
  const temp = mkdtempSync(join(tmpdir(), 'deck-baseline-budget-cap-'))
  const output = join(temp, 'out')
  const qaOut = join(output, 'qa')
  const bin = join(temp, 'bin')
  const root = dirname(fileURLToPath(import.meta.url))
  mkdirSync(qaOut, { recursive: true })
  mkdirSync(bin)
  writeFileSync(join(qaOut, 'template.json'), JSON.stringify({ name: 'baseline-qa', headingFont: 'Georgia', bodyFont: 'Georgia', fontAssets: [] }))
  const mockCli = join(bin, 'databricks')
  writeFileSync(mockCli, '#!/bin/sh\nprintf \'{"access_token":"qa-test-only"}\\n\'\n')
  chmodSync(mockCli, 0o755)
  const server = createServer((req, res) => {
    req.resume()
    res.setHeader('content-type', 'application/json')
    if (req.method === 'GET' && req.url === '/api/deck-templates') {
      res.end(JSON.stringify({ templates: [{ id: 'template-id', name: 'baseline-qa' }] }))
    } else if (req.method === 'POST' && req.url === '/api/deck-templates/template-id/select') {
      res.end('{}')
    } else if (req.method === 'POST' && req.url === '/api/chat') {
      res.setHeader('content-type', 'text/event-stream')
      res.writeHead(200)
      for (const event of [
        { type: 'meta', sessionId: 778 },
        { type: 'usage', usage: { prompt_tokens: 76_000_000, completion_tokens: 0 } },
        { type: 'done' },
      ]) res.write(`data: ${JSON.stringify(event)}\n\n`)
      res.end()
    } else {
      res.writeHead(404)
      res.end('{}')
    }
  })
  let child
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    child = spawn(process.execPath, [join(root, 'deck-visual-baseline.mjs'), 'generate', '--server', `http://127.0.0.1:${address.port}`, '--ds-dir', join(root, 'fixtures/deck-baseline/control-ds'), '--ds', 'qa', '--out', output, '--runs', '1', '--only', 'pt-kpi-cover', '--budget', '150', '--concurrency', '1', '--profile', 'qa-mock', '--email', 'baseline@local.test'], {
      cwd: root,
      env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH || ''}`, PGHOST: '127.0.0.1', PGPORT: '1', PGCONNECT_TIMEOUT: '250' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stderr = ''
    child.stderr.setEncoding('utf8').on('data', (part) => { stderr += part })
    const timer = setTimeout(() => child.kill('SIGTERM'), 10000)
    const [code] = await once(child, 'close')
    clearTimeout(timer)
    const costs = JSON.parse(readFileSync(join(output, 'cost.json'), 'utf8'))
    assert.ok(costs.decks['qa/pt-kpi-cover-r1'].usd <= 150, `billed US$ ${costs.decks['qa/pt-kpi-cover-r1'].usd} exceeds --budget 150`)
    assert.equal(code, 3, stderr)
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) { child.kill('SIGTERM'); await once(child, 'close') }
    if (server.listening) await new Promise((resolve) => server.close(resolve))
    rmSync(temp, { recursive: true, force: true })
  }
})

test('generate aborts EVERY in-flight request when the cap is reached, freezes nothing from them, and bounds the overrun to what was metered', async () => {
  const temp = mkdtempSync(join(tmpdir(), 'deck-baseline-concurrent-cap-'))
  const output = join(temp, 'out')
  const qaOut = join(output, 'qa')
  const bin = join(temp, 'bin')
  const root = dirname(fileURLToPath(import.meta.url))
  mkdirSync(qaOut, { recursive: true })
  mkdirSync(bin)
  writeFileSync(join(qaOut, 'template.json'), JSON.stringify({ name: 'baseline-qa', headingFont: 'Georgia', bodyFont: 'Georgia', fontAssets: [] }))
  const mockCli = join(bin, 'databricks')
  writeFileSync(mockCli, '#!/bin/sh\nprintf \'{"access_token":"qa-test-only"}\\n\'\n')
  chmodSync(mockCli, 0o755)
  // the real per-turn bound (20 rounds x 200k prompt + 32768 out at list price) is US$ 14.55: three of them need a cap above 43.65
  const CAP = 44
  const usage = { prompt_tokens: 10_000_000, completion_tokens: 1_000_000 } // US$ 30 per turn
  const open = []
  let closedByClient = 0
  const server = createServer((req, res) => {
    req.resume()
    if (req.method === 'GET' && req.url === '/api/deck-templates') {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ templates: [{ id: 'template-id', name: 'baseline-qa' }] }))
    } else if (req.method === 'POST' && req.url === '/api/deck-templates/template-id/select') {
      res.setHeader('content-type', 'application/json')
      res.end('{}')
    } else if (req.method === 'POST' && req.url === '/api/chat') {
      const idx = open.length
      open.push(res)
      res.on('close', () => { if (!res.writableFinished) closedByClient++ })
      res.setHeader('content-type', 'text/event-stream')
      res.writeHead(200)
      res.write(`data: ${JSON.stringify({ type: 'meta', sessionId: 780 + idx })}\n\n`)
      // the workers start 1.5 s apart: once all three turns are open, the FIRST reports US$ 30 (past its own bound, so the arithmetic of the reservations is void)
      // and ends; the other two stream nothing and only end if the harness lets them
      if (open.length === 3) setTimeout(() => { open[0].write(`data: ${JSON.stringify({ type: 'usage', usage })}\n\n`); open[0].write(`data: ${JSON.stringify({ type: 'done' })}\n\n`); open[0].end() }, 200)
    } else {
      res.statusCode = 404
      res.end('{}')
    }
  })
  let child
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    child = spawn(process.execPath, [join(root, 'deck-visual-baseline.mjs'), 'generate', '--server', `http://127.0.0.1:${address.port}`, '--ds-dir', join(root, 'fixtures/deck-baseline/control-ds'), '--ds', 'qa', '--out', output, '--runs', '3', '--only', 'pt-kpi-cover', '--budget', String(CAP), '--concurrency', '3', '--profile', 'qa-mock', '--email', 'baseline@local.test'], {
      cwd: root,
      env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH || ''}`, PGHOST: '127.0.0.1', PGPORT: '1', PGCONNECT_TIMEOUT: '250' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stderr = ''
    child.stderr.setEncoding('utf8').on('data', (part) => { stderr += part })
    const timer = setTimeout(() => child.kill('SIGTERM'), 20000)
    const [code] = await once(child, 'close')
    clearTimeout(timer)
    const costs = JSON.parse(readFileSync(join(output, 'cost.json'), 'utf8'))
    assert.equal(open.length, 3, `all three bounds fit under the cap, so three turns were in flight: ${stderr}`)
    assert.equal(code, 3, stderr)
    assert.equal(costs.stoppedAtCap, true)
    assert.equal(closedByClient, 2, 'the two turns still streaming nothing were aborted by the harness at the cap, not left to run')
    assert.ok(costs.overCapUsd <= 30, `US$ ${costs.overCapUsd} over the cap exceeds the one turn that was metered (US$ 30)`)
    for (const f of readdirSync(join(output, 'qa'))) assert.ok(!/-r\d+\.json$/.test(f), `${f}: a deck cut at the cap is not frozen`)
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) { child.kill('SIGTERM'); await once(child, 'close') }
    for (const r of open) r.destroy()
    if (server.listening) await new Promise((resolve) => server.close(resolve))
    rmSync(temp, { recursive: true, force: true })
  }
})

test('BudgetGuard settles a reservation: reserved goes back to 0 and the actual cost is spent; an unknown cost charged as the reservation keeps the cap', () => {
  const g = new BudgetGuard({ capUsd: 10, safety: 1, firstDeckUsd: 4 })
  const r1 = g.expected()
  assert.equal(g.canStart(r1), true)
  assert.equal(g.canStart(g.expected()), true)
  assert.equal(g.reserved, 8)
  g.add(1, r1)
  assert.equal(g.reserved, 4)
  assert.equal(g.spent, 1)
  g.add(4, 4) // a deck with nothing known about its bill is charged its reservation
  assert.equal(g.reserved, 0)
  assert.equal(g.spent, 5)
  assert.equal(g.canStart(5), true)
  assert.equal(g.canStart(0.01), false)
})

// ---- T9: the AFTER run records the review and compares against the §7.2 targets ---------------------------------------------------------------------

test('collectTurn records the review: per-slide states with their skip reason, the summary and the tail after the last streamed slide', () => {
  const ev = (t, event) => ({ t, event })
  const turn = collectTurn([
    ev(10, { type: 'meta', sessionId: 5 }),
    ev(1000, { type: 'deck_slide_delta', index: 0, chunk: 'a' }),
    ev(2000, { type: 'deck_slide_review', index: 0, state: 'checking', attempt: 0 }),
    ev(3000, { type: 'deck_slide_delta', index: 1, chunk: 'b' }),
    ev(4000, { type: 'deck_slide_review', index: 0, state: 'fixed', attempt: 1, counts: { contrast: 0 } }),
    ev(9000, { type: 'deck_slide_review', index: 1, state: 'skipped', attempt: 0, reason: 'chart_unrendered' }),
    ev(10000, { type: 'deck_review_summary', summary: { checked: 1, fixed: 1, issues: 0, skipped: 1, remaining: {}, mode: 'full' } }),
    ev(10100, { type: 'blocks', blocks: [{ type: 'deck-html', slides: ['<section>a</section>', '<section>b</section>'] }] }),
  ])
  assert.equal(turn.review.tailMs, 7000, 'summary time minus the last streamed delta')
  assert.deepEqual(turn.review.slides, { 0: { state: 'fixed', fixes: 1 }, 1: { state: 'skipped', reason: 'chart_unrendered', fixes: 0 } })
  assert.equal(turn.review.summary.skipped, 1)
  assert.equal(collectTurn([ev(1, { type: 'done' })]).review, null, 'no review events, no review')
})

test('reviewOutcomeOf mirrors leaseOutcomeOf: incomplete unless fully clean; passed vs fixed', () => {
  const s = (o) => ({ checked: 3, fixed: 0, issues: 0, skipped: 0, remaining: {}, mode: 'full', ...o })
  assert.equal(reviewOutcomeOf(s({})), 'passed')
  assert.equal(reviewOutcomeOf(s({ fixed: 1 })), 'fixed')
  assert.equal(reviewOutcomeOf(s({ skipped: 1 })), 'incomplete')
  assert.equal(reviewOutcomeOf(s({ issues: 1 })), 'incomplete')
  assert.equal(reviewOutcomeOf(s({ remaining: { contrast: 2 } })), 'incomplete')
  assert.equal(reviewOutcomeOf(s({ checked: 0 })), 'incomplete')
  assert.equal(reviewOutcomeOf(null), null)
})

test('deckMetrics carries the review: outcome, tail, skipped reasons and the review ledger share', () => {
  const m = deckMetrics([{ html: '<section>a</section>', m: slideMetrics(report([])) }], {
    review: { tailMs: 12000, summary: { checked: 1, fixed: 0, issues: 0, skipped: 1, remaining: {}, mode: 'full' }, slides: { 0: { state: 'skipped', reason: 'budget', fixes: 0 } } },
    reviewUsage: { prompt_tokens: 500, completion_tokens: 50, usd: 0.01 },
  })
  assert.equal(m.reviewOutcome, 'incomplete')
  assert.equal(m.reviewTailMs, 12000)
  assert.deepEqual(m.reviewSkipReasons, { budget: 1 })
  assert.equal(m.reviewTokens, 550)
})

test('compareSets: the §7.2 targets per DS, met or missed, with the "not measurable" flag for a near-silent baseline', () => {
  const deck = (o) => ({ overflow: 0, misalignment: 0, contrast: 0, errors: 0, zeroErrors: true, adherence: 0.9, firstVisibleMs: 2000, reviewTailMs: 10000, promptTokens: 100, completionTokens: 100, reviewTokens: 0, ...o })
  const before = { ref: { decks: [deck({ overflow: 5, errors: 5, contrast: 3 }), deck({ overflow: 5, errors: 5, contrast: 3 }), deck({ overflow: 0, contrast: 1 })] }, ctl: { decks: [deck({}), deck({})] } }
  const good = { ref: { decks: [deck({ promptTokens: 120, completionTokens: 120 }), deck({ promptTokens: 120, completionTokens: 120 }), deck({ promptTokens: 120, completionTokens: 120 })] }, ctl: { decks: [deck({}), deck({})] } }
  const rows = compareSets(before, good)
  const row = (ds, id) => rows.find((r) => r.ds === ds && r.id === id)
  assert.equal(row('ref', 'overflow').met, true)
  assert.equal(row('ref', 'contrast').met, true)
  assert.equal(row('ref', 'tokens').met, true, '+20%')
  assert.equal(row('ref', 'misalignment').measurable, false, 'a baseline of 0 cannot show -50%')
  assert.equal(row('ctl', 'noRegression').met, true)
  const bad = { ref: { decks: [deck({ overflow: 5, contrast: 2, reviewTailMs: 100000, firstVisibleMs: 4000, promptTokens: 150, completionTokens: 150, adherence: 0.5 }), deck({ promptTokens: 150, completionTokens: 150 }), deck({ promptTokens: 150, completionTokens: 150 })] }, ctl: { decks: [deck({ overflow: 1 }), deck({})] } }
  const rb = compareSets(before, bad)
  const rowb = (ds, id) => rb.find((r) => r.ds === ds && r.id === id)
  assert.equal(rowb('ref', 'overflow').met, false)
  assert.equal(rowb('ref', 'contrast').met, false, '1 of 3 decks with contrast is not >= 95% at 0')
  assert.equal(rowb('ref', 'tokens').met, false, '+50%')
  assert.equal(rowb('ref', 'adherence').met, false)
  assert.equal(rowb('ctl', 'noRegression').met, false)
})

// ---- F5a: the split metrics, the absolute targets, the cap label, the data-heavy prompts, the neutral DS ----

test('slideMetrics splits text_overflow, out_of_bounds (text errors), empty_slide and text_too_small; `overflow` stays the combined legacy bucket', () => {
  const m = slideMetrics(report([
    finding('text_overflow'), finding('out_of_bounds'), finding('out_of_bounds'), finding('out_of_bounds', 'warn'),
    finding('empty_slide'), finding('text_too_small', 'warn'), finding('text_too_small', 'warn'),
  ]))
  assert.equal(m.textOverflow, 1)
  assert.equal(m.outOfBounds, 2, 'text out_of_bounds errors only; image bleed warnings are not counted')
  assert.equal(m.emptySlide, 1)
  assert.equal(m.textTooSmall, 2)
  assert.equal(m.overflow, 3, 'text_overflow + text out_of_bounds, as the §7.2 BEFORE reports measured it')
})

test('reviewIncompleteCauses is always on: geometry / contrast / asset / skipped, from the measured slides, with or without a review', () => {
  const sl = (rep) => ({ html: '<section>x</section>', m: slideMetrics(report(rep.f, {}, rep.inc || 0)) })
  const slides = [
    sl({ f: [finding('text_overlap')] }), sl({ f: [finding('out_of_bounds')] }), sl({ f: [] }), sl({ f: [], inc: 2 }),
    sl({ f: [finding('contrast')] }), sl({ f: [finding('broken_asset')] }), sl({ f: [finding('empty_slide')] }),
  ]
  const none = reviewIncompleteCauses(slides, {})
  assert.deepEqual(none, { geometry: 3, contrast: 1, contrast_by_vision: 0, contrast_unverified: 1, asset: 1, skipped: 0, total: 6 }, 'no review ran: the measured slides still count, incomplete contrast is unverified')
  const withSkip = reviewIncompleteCauses([sl({ f: [] })], { review: { summary: { checked: 1, fixed: 0, issues: 0, skipped: 2, remaining: {}, mode: 'full' }, slides: {} } })
  assert.deepEqual(withSkip, { geometry: 0, contrast: 0, contrast_by_vision: 0, contrast_unverified: 0, asset: 0, skipped: 2, total: 2 })
  const m = deckMetrics(slides, {})
  assert.equal(m.reviewIncompleteDeck, true)
  assert.deepEqual(m.reviewIncomplete, none)
  assert.equal(deckMetrics([sl({ f: [] })], {}).reviewIncompleteDeck, false)
})

test('deckMetrics carries the split buckets, text_too_small, and the fit outcome mix when a slide has one (F5b hook)', () => {
  const slides = [
    { html: 'a', m: slideMetrics(report([finding('text_overflow'), finding('out_of_bounds')])), fit: { outcome: 'fitted', scale: 0.88 } },
    { html: 'b', m: slideMetrics(report([finding('text_too_small', 'warn')])), fit: { outcome: 'clean', scale: 1 } },
    { html: 'c', m: slideMetrics(report([])), fit: { outcome: 'over_capacity', scale: 0.64 } },
  ]
  const m = deckMetrics(slides, {})
  assert.equal(m.textOverflow, 1)
  assert.equal(m.outOfBounds, 1)
  assert.equal(m.textTooSmall, 1)
  assert.deepEqual(m.fitMix, { clean: 1, fitted: 1, over_capacity: 1 })
  assert.equal(deckMetrics([{ html: 'a', m: slideMetrics(report([])) }], {}).fitMix, null, 'no fit measured: null, not zeros')
})

const deckOf = (o) => ({ id: 'p', run: 1, slides: 2, overflow: 0, textOverflow: 0, outOfBounds: 0, emptySlide: 0, textTooSmall: 0, misalignment: 0, overlap: 0, contrast: 0, contrastIncomplete: 0, fontFallback: 0, brokenAssets: 0, fallbackSlides: 0, missingSlides: 0, errors: 0, zeroErrors: true, adherence: 1, firstVisibleMs: 1000, totalMs: 1000, promptTokens: 1, completionTokens: 1, reviewIncomplete: { geometry: 0, contrast: 0, asset: 0, skipped: 0, total: 0 }, reviewIncompleteDeck: false, geometrySlides: 0, reviewTailMs: 20000, fitMix: null, ...o })

test('absoluteTargets: the §6 targets from one set alone (no BEFORE), per DS', () => {
  const sets = {
    a: { decks: [deckOf({}), deckOf({})] },
    b: { decks: [deckOf({ reviewIncompleteDeck: true, reviewIncomplete: { geometry: 1, contrast: 0, asset: 0, skipped: 0, total: 1 }, geometrySlides: 1, textTooSmall: 1, reviewTailMs: 95000 }), deckOf({})] },
  }
  const rows = absoluteTargets(sets)
  const row = (ds, id) => rows.find((r) => r.ds === ds && r.id === id)
  assert.equal(row('a', 'reviewIncomplete').met, true)
  assert.equal(row('b', 'reviewIncomplete').met, false)
  assert.equal(row('b', 'reviewIncomplete').value, 1, '1 deck with the review incomplete')
  assert.equal(row('a', 'geometry').met, true)
  assert.equal(row('b', 'geometry').met, false)
  assert.equal(row('a', 'textTooSmall').met, true)
  assert.equal(row('b', 'textTooSmall').met, false)
  assert.equal(row('a', 'reviewTail').met, true)
  assert.equal(row('b', 'reviewTail').met, false, 'p95 95 s > 90 s')
  assert.equal(row('a', 'fitMix').value, null, 'no --fit run: reported as not measured')
})

test('renderReport carries the §6 targets and the split columns WITHOUT --before', () => {
  const md = renderReport({ doc: 'v2', model: 'm', generatedAt: 'x', sets: { a: { dsHash: 'h', decks: [deckOf({ outOfBounds: 2, emptySlide: 1, reviewIncompleteDeck: true, reviewIncomplete: { geometry: 1, contrast: 0, asset: 0, skipped: 1, total: 2 } })] } } })
  assert.match(md, /## Targets \(§6\)/)
  assert.match(md, /0 decks with the review incomplete/)
  assert.match(md, /Out of bounds \(text\)/)
  assert.match(md, /Empty slide/)
  assert.match(md, /Review incomplete: geometry/)
  assert.match(md, /Review incomplete by cause/)
})

test('the report lists the .pptx raster sample (10 decks, 5 per in-repo DS) and is deterministic', () => {
  const mk = (ds) => ({ decks: Array.from({ length: 14 }, (_, i) => deckOf({ id: `p${i}`, run: 1 + (i % 3), ds })) })
  const sets = { ctl: mk('ctl'), neutral: mk('neutral') }
  const a = pptxRasterSample(sets, 10)
  assert.equal(a.length, 10)
  assert.equal(a.filter((d) => d.ds === 'ctl').length, 5)
  assert.equal(a.filter((d) => d.ds === 'neutral').length, 5)
  assert.deepEqual(pptxRasterSample(sets, 10), a)
  assert.equal(new Set(a.map((d) => `${d.ds}/${d.id}-r${d.run}`)).size, 10)
  const md = renderReport({ doc: 'v2', model: 'm', generatedAt: 'x', sets: { ctl: { dsHash: 'h', decks: [deckOf({ id: 'p0' })] } }, pptxSample: a })
  assert.match(md, /## \.pptx raster sample/)
  assert.match(md, /scripts\/pptx-to-png\.sh/)
  assert.match(md, new RegExp(`${a[0].ds}/${a[0].id}-r${a[0].run}`))
})

test('the cost cap label is the live cap (US$ 150), never a hard-coded 100, and follows --budget when the cost file records it', () => {
  assert.equal(DEFAULT_CAP_USD, 150)
  assert.equal(benchmarkCapUsd({ capUsd: 80, decks: {} }), 80, 'recorded by generate')
  assert.equal(benchmarkCapUsd({ decks: {} }), 150)
  assert.equal(benchmarkCapUsd(null), 150)
  const md = renderReport({ doc: 'v2', model: 'm', generatedAt: 'x', sets: {}, cost: { usd: 1, estimatedUsd: 1, capUsd: benchmarkCapUsd(null), promptTokens: 1, completionTokens: 1 } })
  assert.match(md, /cap US\$ 150/)
  assert.doesNotMatch(md, /cap US\$ 100/)
})

test('the 4 synthetic data-heavy prompts: in-prompt data (no Genie), flagged synthetic, covering the dry-run class', () => {
  const prompts = JSON.parse(readFileSync(fileURLToPath(new URL('./fixtures/deck-baseline/prompts.json', import.meta.url)), 'utf8'))
  const syn = prompts.filter((p) => p.synthetic)
  assert.equal(syn.length, 4)
  const covered = new Set(syn.flatMap((p) => p.covers))
  for (const c of ['data-table-12x5', 'kpi-3-charts', 'comparison-matrix-6x4', 'timeline-long-labels']) assert.ok(covered.has(c), c)
  const table = syn.find((p) => p.covers.includes('data-table-12x5'))
  assert.equal(table.slides, 5)
  assert.ok((table.prompt.match(/\n\|/g) || []).length >= 13, 'the 12 rows + header are in the prompt as a markdown table')
  for (const p of syn) {
    assert.ok(p.prompt.length > 300, p.id)
    assert.doesNotMatch(p.prompt, /genie|databricks|workspace/i, `${p.id}: synthetic, no live data`)
    assert.match(p.prompt, /perguntas|questions|preguntas/i, `${p.id}: tells the model not to ask`)
  }
})

test('the 2nd in-repo DS: scripts/fixtures/ds-specimens/neutral is a generate-able bundle, and the corporate DS is not in the repo', () => {
  const dir = fileURLToPath(new URL('./fixtures/ds-specimens/neutral/', import.meta.url))
  const man = JSON.parse(readFileSync(`${dir}_ds_manifest.json`, 'utf8'))
  assert.equal(man.namespace, 'neutral_specimens')
  assert.ok(readFileSync(`${dir}colors_and_type.css`, 'utf8').length > 100)
  const src = readFileSync(fileURLToPath(new URL('./deck-visual-baseline.mjs', import.meta.url)), 'utf8')
  assert.match(src, /ds-specimens\/neutral/, 'the header documents the neutral DS command')
  assert.doesNotMatch(src, new RegExp('Down' + 'loads'), 'no path to the local corporate DS in the repo')
})

test('the §6 raster sample uses five decks from each in-repo DS and excludes the corporate ref set', () => {
  const mk = (ds) => ({ decks: Array.from({ length: 14 }, (_, i) => deckOf({ id: `p${i}`, run: 1 + (i % 3), ds })) })
  const sample = pptxRasterSample({ ctl: mk('ctl'), neutral: mk('neutral'), ref: mk('ref') }, 10)
  assert.equal(sample.length, 10)
  assert.equal(sample.filter((d) => d.ds === 'ctl').length, 5)
  assert.equal(sample.filter((d) => d.ds === 'neutral').length, 5)
  assert.ok(sample.every((d) => d.ds !== 'ref'))
})

test('the §6 target table names fix calls and content guard gates', () => {
  const md = renderReport({ doc: 'v2', model: 'm', generatedAt: 'x', sets: { ctl: { dsHash: 'h', decks: [deckOf({})] } } })
  assert.ok(md.includes('Fix calls per slide') && md.includes('Content guard violations'), 'both §6 Tier-2 gates remain visible even when not measured')
})

test('the per-deck report exposes every §6 counted review metric, even when unavailable', () => {
  const md = renderReport({ doc: 'v2', model: 'm', generatedAt: 'x', sets: { ctl: { dsHash: 'h', decks: [deckOf({})] } } })
  for (const metric of ['Condensed', 'Rejected by reason', 'Review tokens per deck', 'Review tail p50']) {
    assert.ok(md.includes(metric), `missing §6 metric: ${metric}`)
  }
})

test('BudgetGuard fails closed for a non-finite --budget value', () => {
  assert.equal(new BudgetGuard({ capUsd: Number.NaN }).canStart(), false)
})

test('the geometry target cannot pass when an expected slide was not measured', () => {
  const rows = absoluteTargets({ ctl: { decks: [{ slides: 0, missingSlides: 4, geometrySlides: 0, textTooSmall: 0, reviewIncompleteDeck: false }] } })
  assert.notEqual(rows.find((r) => r.id === 'geometry').met, true)
})

test('synthetic prompts do not use the flagged organization names', () => {
  const prompts = JSON.parse(readFileSync(fileURLToPath(new URL('./fixtures/deck-baseline/prompts.json', import.meta.url)), 'utf8'))
  for (const p of prompts.filter((x) => x.synthetic)) {
    assert.doesNotMatch(p.prompt, /Aurora Pagamentos|Northwind Fulfilment|Cobre Andino|Estaleiro Atlântico/i, p.id)
  }
})

test('the tracked repository contains no corporate DS Downloads path', () => {
  const root = dirname(dirname(fileURLToPath(import.meta.url)))
  const pathNeedle = 'Databricks_Corporate_' + 'Slides_Design_System'
  let matches = ''
  try {
    matches = execFileSync('git', ['-C', root, 'grep', '-l', '-F', pathNeedle, 'HEAD', '--'], { encoding: 'utf8' })
  } catch (error) {
    if (error.status !== 1) throw error
  }
  assert.equal(matches, '', 'tracked repository still includes the corporate DS path')
})

test('synthetic prompts name no organisation: no capitalised org-like word outside a small allowlist of generic terms', () => {
  const prompts = JSON.parse(readFileSync(fileURLToPath(new URL('./fixtures/deck-baseline/prompts.json', import.meta.url)), 'utf8'))
  // generic words a prompt may capitalise: months, the generic vendor letters, public payment/unit terms, acronyms
  const ok = new Set(['English', 'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec', 'Janeiro', 'Março', 'Maio', 'Junho', 'Julho', 'Setembro', 'Novembro', 'Alfa', 'Beta', 'Gamma', 'Delta', 'Pix', 'ATM', 'TED', 'QR', 'Code', 'KPI', 'USD', 'ERP', 'API', 'NPS'])
  for (const p of prompts.filter((x) => x.synthetic)) {
    const body = p.prompt.split('\n').filter((l) => !l.startsWith('|')).join('\n')
    // drop each sentence's first word and each "Slide n:" / "Diapositiva n:" label, then look for capitalised words (acronyms of 2 letters are state codes, not names)
    const words = body.replace(/(^|[.!?:;]\s+)\S+/g, '$1').replace(/(Slide|Diapositiva)\s+\d+:\s*\S*/g, '').match(/\b[A-ZÁÉÍÓÚÂÊÔÃÕÇ][\wáéíóúâêôãõç]{2,}\b/g) || []
    assert.deepEqual(words.filter((w) => !ok.has(w)), [], `${p.id}: capitalised words that could be an organisation name`)
  }
  // and the detector does catch the old shape
  assert.ok(('para o comitê da Aurora Pagamentos hoje'.match(/\b[A-ZÁÉÍÓÚÂÊÔÃÕÇ][\wáéíóúâêôãõç]{2,}\b/g) || []).some((w) => !ok.has(w)))
})

test('no tracked file carries a Downloads path, the corporate DS folder name or a user home path', () => {
  const root = dirname(dirname(fileURLToPath(import.meta.url)))
  const files = execFileSync('git', ['-C', root, 'ls-files', '-z', '--', '.', ':!package-lock.json', ':!client/dist'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\0').filter(Boolean)
  // the patterns are built at runtime so this file does not match itself; /Users/<name> (a real macOS home) and /home/<name> are personal paths, `/Users/<me>`-style placeholders and workspace paths (`/Workspace/Users/`) are not
  const bad = [new RegExp('Down' + 'loads/'), new RegExp('Corporate_' + 'Slides'), new RegExp('(?<!Workspace)/Users/(?!<|\\$|%|\\{)[a-z][a-z0-9._-]+/'), new RegExp('/home/(?!app\\b|runner\\b)[a-z][a-z0-9._-]+/')]
  const hits = []
  for (const f of files) {
    let text
    try { text = readFileSync(join(root, f), 'utf8') } catch { continue }
    if (text.includes('\0')) continue
    for (const re of bad) if (re.test(text)) hits.push(`${f} (${re.source})`)
  }
  assert.deepEqual(hits, [])
})

test('--budget: finite positive numbers only; TurnMeter cuts a turn the moment its spend reaches the allowance', () => {
  assert.equal(parseBudget('150'), 150)
  assert.equal(parseBudget('12.5'), 12.5)
  for (const bad of ['NaN', 'abc', '', '-1', '0', 'Infinity', '1e3', undefined]) assert.throws(() => parseBudget(bad), /--budget/, String(bad))
  const m = new TurnMeter({ allowanceUsd: 1 })
  assert.equal(m.watch({ type: 'deck_slide_delta' }, 3000), false, '1000 estimated completion tokens = US$ 0.01')
  assert.equal(m.watch({ type: 'usage', usage: { prompt_tokens: 400_000, completion_tokens: 10_000 } }, 100), false, 'US$ 0.90')
  assert.equal(m.watch({ type: 'usage', usage: { prompt_tokens: 500_000, completion_tokens: 10_000 } }, 100), true, 'US$ 1.10 reaches the allowance')
  const two = new TurnMeter({ allowanceUsd: 1, baseUsd: 0.95 })
  assert.equal(two.watch({ type: 'meta' }, 10), false)
  assert.equal(two.watch({ type: 'usage', usage: { prompt_tokens: 50_000, completion_tokens: 0 } }, 10), true, 'the first turn of the deck counts')
  const g = new BudgetGuard({ capUsd: 20, safety: 1, firstDeckUsd: 1 })
  assert.equal(g.canStart(TURN_BOUND_USD), true)
  assert.equal(g.allowance(TURN_BOUND_USD), 20 - 0, 'a turn may spend what the others did not reserve')
  assert.equal(g.canStart(TURN_BOUND_USD), false, 'a second bound (US$ 14.55) no longer fits under 20')
  // the bound is computed from the app's own limits, never a fixed number: it follows MODEL_LIMITS, and those mirror the source
  assert.ok(Math.abs(TURN_BOUND_USD - MODEL_LIMITS.maxRounds * ((MODEL_LIMITS.contextTokens * 2 + MODEL_LIMITS.maxOutTokens * 10) / 1e6)) < 1e-9)
})

test('the harness guard classifier is derived from the server reason lists: it cannot drift (S7 QA r2)', async () => {
  const { GUARD_REASONS, REJECT_REASONS } = await import('../server/deckReviewReasons.ts')
  const slides = [{ html: 'x', m: slideMetrics(report([])) }]
  const count = (reason) => deckMetrics(slides, { review: { summary: { checked: 1, fixed: 0, issues: 0, skipped: 0, remaining: {}, mode: 'full', rejected: { [reason]: 1 } }, slides: {} } }).reviewGuardViolations
  for (const r of REJECT_REASONS) {
    const guard = GUARD_REASONS.includes(r) && r !== 'no_section'
    assert.equal(count(r), guard ? 1 : 0, `${r}: ${guard ? 'a guard violation' : 'not a guard violation'}`)
  }
  for (const r of ['figure_dropped', 'figure_changed', 'asset_dropped']) assert.equal(count(r), 1, r)
  for (const r of ['empty', 'fix_failed', 'cancelled', 'no_section']) assert.equal(count(r), 0, r)
})

test('the §6 rows come from the review events: fix calls per slide, content-guard violations, condensed, rejected by reason', () => {
  const slides = [{ html: 'x', m: slideMetrics(report([])) }]
  const rev = { tailMs: 1000, summary: { checked: 4, fixed: 2, issues: 0, skipped: 0, remaining: {}, mode: 'full', condensed: 1 }, slides: { 0: { state: 'fixed', fixes: 2, rejected: { not_better: 1, numbers_changed: 2 } }, 1: { state: 'fixed', fixes: 1 }, 2: { state: 'passed', fixes: 0 }, 3: { state: 'passed', fixes: 0 } } }
  const m = deckMetrics(slides, { review: rev })
  assert.equal(m.reviewFixCalls, 3)
  assert.equal(m.reviewSlidesChecked, 4)
  assert.deepEqual(m.reviewRejected, { not_better: 1, numbers_changed: 2 })
  assert.equal(m.reviewGuardViolations, 2, 'a guard reason counts; not_better does not')
  assert.equal(m.reviewCondensed, 1)
  const none = deckMetrics(slides, {})
  assert.equal(none.reviewFixCalls, null)
  assert.equal(none.reviewRejected, null)
  const rows = absoluteTargets({ ctl: { decks: [deckOf(m)] }, ref: { decks: [deckOf({})] } })
  assert.equal(rows.find((r) => r.ds === 'ctl' && r.id === 'fixCalls').met, true, '0.75 <= 1.44')
  assert.equal(rows.find((r) => r.ds === 'ctl' && r.id === 'contentGuard').met, false)
  assert.equal(rows.find((r) => r.ds === 'ref' && r.id === 'fixCalls').met, null, 'no review: not measured')
  const md = renderReport({ doc: 'v2', model: 'm', generatedAt: 'x', sets: { ctl: { dsHash: 'h', decks: [deckOf(m)] } } })
  assert.match(md, /Condensed \(slides\) \| 1/)
  assert.match(md, /Rejected by reason \| not_better 1, numbers_changed 2/)
  assert.match(md, /Review tail p50 \/ p95/)
})

test('geometry target: partial coverage is NOT MET (incomplete) and the finding count is reported apart from the slide count', () => {
  const rows = absoluteTargets({ ctl: { decks: [deckOf({ slides: 3, missingSlides: 1, geometrySlides: 0, geometryFindings: 0 })] }, b: { decks: [deckOf({ slides: 2, geometrySlides: 1, geometryFindings: 4 })] } })
  const g = (ds) => rows.find((r) => r.ds === ds && r.id === 'geometry')
  assert.equal(g('ctl').met, false)
  assert.equal(g('ctl').incomplete, true)
  assert.equal(g('b').findings, 4)
  assert.equal(g('b').value, 1, '1 slide carries the 4 findings')
  const md = renderReport({ doc: 'v2', model: 'm', generatedAt: 'x', sets: { ctl: { dsHash: 'h', decks: [deckOf({ slides: 3, missingSlides: 1 })] } } })
  assert.match(md, /NOT MET \(incomplete\)/)
  assert.match(md, /1 expected slides NOT measured/)
})

test('the default .pptx sample names an unavailable in-repo DS instead of substituting ref', () => {
  const sets = { ctl: { decks: Array.from({ length: 6 }, (_, i) => deckOf({ id: `p${i}`, run: 1 })) }, ref: { decks: Array.from({ length: 6 }, (_, i) => deckOf({ id: `q${i}`, run: 1 })) } }
  const sample = pptxRasterSample(sets, 10)
  assert.equal(sample.length, 5)
  assert.ok(sample.every((d) => d.ds === 'ctl'))
  assert.deepEqual(pptxSampleMissing(sets), ['neutral'])
  const md = renderReport({ doc: 'v2', model: 'm', generatedAt: 'x', sets, pptxSample: sample })
  assert.match(md, /Sample unavailable for `neutral`/)
  assert.doesNotMatch(md, /- `ref\//)
})

// ---------------------------------------------------------------------------------------------------------------
// F5b: `measure --fit` (offline) and the Tier 1 numbers
// ---------------------------------------------------------------------------------------------------------------

// `pre` = fit-target findings of the untouched slide (0 slack). The fit's score also counts its slack hits (1 each, a finding is 10 or 1 for a warn), so a score below 10 stands for slack-only here
const fitSlideOf = (outcome, before, after, findings = [], pre = before >= 10 ? 1 : 0) => ({ html: 'x', m: slideMetrics(report(findings)), fit: { outcome, scale: 1, before, after, pre } })

test('Tier 1 counts the slides with fit-target findings that come out clean, and every residual must be over_capacity', () => {
  const m = deckMetrics([
    fitSlideOf('clean', 0, 0),
    fitSlideOf('fitted', 10, 0),
    fitSlideOf('fitted', 11, 0),
    fitSlideOf('over_capacity', 20, 10, [finding('text_overflow')]),
    fitSlideOf('over_capacity', 1, 1), // slack only: the fit's score is above 0, the final lint is clean
    fitSlideOf('fitted', 10, 0, [finding('text_overlap')]), // the fit said clean, the final lint disagrees: a residual, and not over_capacity
  ], {})
  assert.deepEqual(m.fitTier1, { slides: 6, withFinding: 4, cleaned: 2, residual: 2, residualNotOverCapacity: 1, residualSlackOnly: 1, introduced: 0 })
  const t = tier1Of([{ id: 'a', ...m }, { id: 'b', ...deckMetrics([fitSlideOf('fitted', 10, 0)], {}) }, { id: 'c', fitTier1: undefined }])
  assert.equal(t.withFinding, 5)
  assert.equal(t.cleaned, 3)
  assert.equal(t.pctClean, 60)
  assert.deepEqual(t.residualByPrompt, { a: 2 })
  assert.equal(tier1Of([{ id: 'c' }]), null, 'no --fit run: not measured')
  const row = absoluteTargets({ d: { decks: [{ id: 'a', ...m }] } }).find((r) => r.id === 'fitTier1')
  assert.equal(row.met, false, '60% and one residual that is not over_capacity')
  assert.equal(absoluteTargets({ d: { decks: [{ id: 'a', ...deckMetrics([fitSlideOf('fitted', 10, 0)], {}) }] } }).find((r) => r.id === 'fitTier1').met, true)
})

test('a finding that appears only after the fit is counted as introduced, not as a residual', () => {
  const m = deckMetrics([fitSlideOf('fitted', 1, 0, [finding('text_overlap')], 0)], {})
  assert.deepEqual(m.fitTier1, { slides: 1, withFinding: 0, cleaned: 0, residual: 0, residualNotOverCapacity: 0, residualSlackOnly: 0, introduced: 1 })
  assert.equal(absoluteTargets({ d: { decks: [{ id: 'a', ...m }] } }).find((r) => r.id === 'fitTier1').met, false)
})

test('the report carries the Tier 1 section, and nothing when --fit did not run', () => {
  const withFit = { ctl: { dsHash: 'h', decks: [deckOf({ id: 'p1', fitMix: { clean: 0, fitted: 1, over_capacity: 1 }, fitTier1: { slides: 2, withFinding: 2, cleaned: 1, residual: 1, residualNotOverCapacity: 0, residualSlackOnly: 0, introduced: 0 } })] } }
  const md = renderReport({ doc: 'legacy', model: 'm', generatedAt: 't', sets: withFit })
  assert.match(md, /## Tier 1: the fit alone, offline/)
  assert.match(md, /clean after: \*\*1\*\* \(\*\*50\.0%\*\*/)
  assert.match(md, /Residual by prompt: p1 1/)
  assert.doesNotMatch(renderReport({ doc: 'legacy', model: 'm', generatedAt: 't', sets: { ctl: { dsHash: 'h', decks: [deckOf({})] } } }), /Tier 1: the fit alone/)
})

test('loadFitHook fails closed when shared/slideFit is absent or incomplete', async () => {
  await assert.rejects(loadFitHook(async () => { throw new Error('Cannot find module') }), /needs shared\/slideFit.*could not be loaded.*Cannot find module/)
  await assert.rejects(loadFitHook(async () => ({ fitInPage() {}, stampForFit() {} })), /`applyFitPatch` is missing/)
  const hook = await loadFitHook()
  assert.equal(typeof hook.fitLoop, 'function', 'the real module loads')
})

test('`measure --fit` re-measures a frozen deck offline: the overflowing slide is fitted, the report has Tier 1, no model is called', async () => {
  const { chromium } = await import('@playwright/test')
  let browser
  try {
    browser = await chromium.launch()
  } catch {
    browser = await chromium.launch({ channel: 'chrome' }) // no silent infra-skip: if neither exists this test fails
  }
  assert.ok(browser, 'Chromium is present')
  await browser.close()
  const dir = mkdtempSync(join(tmpdir(), 'f5b-measure-'))
  try {
    const dsDir = join(dir, 'in', 'ctl')
    mkdirSync(dsDir, { recursive: true })
    writeFileSync(join(dsDir, 'ds.json'), JSON.stringify({ ds: 'ctl', dsHash: 'h', source: 'x', name: 'x' }))
    writeFileSync(join(dsDir, 'template.json'), JSON.stringify({ id: 1, name: 'x', primaryColor: '#123456', secondaryColor: '#345678', accentColor: '#c05a1e', backgroundColor: '#ffffff', headingFont: 'Georgia', bodyFont: 'Georgia', fontAssets: [] }))
    const para = (n) => Array.from({ length: n }, (_, i) => `<p style="margin:0 0 8px">Item ${i} of the plan: a sentence long enough to wrap onto a second line of the card when the box is narrow.</p>`).join('')
    const over = `<section style="padding:48px 64px"><h1 style="margin:0 0 16px">Plan</h1><div style="font-size:26px;line-height:1.35">${para(9)}</div></section>`
    const fine = '<section style="padding:48px 64px"><h1>Hello</h1><p>One short line.</p></section>'
    writeFileSync(join(dsDir, 'p-r1.json'), JSON.stringify({ id: 'p', run: 1, ds: 'ctl', lang: 'en', expectedSlides: 2, kind: 'deck', slides: [over, fine] }))
    const out = join(dir, 'out')
    const r = spawnSyncNode([join(root, 'deck-visual-baseline.mjs'), 'measure', '--in', join(dir, 'in'), '--doc', 'v2', '--out', out, '--fit'])
    assert.equal(r.status, 0, r.stderr)
    const rep = JSON.parse(readFileSync(join(out, 'report.json'), 'utf8')).sets.ctl.decks[0]
    assert.ok(rep.fitMix, 'the fit mix is filled')
    assert.equal(rep.fitMix.clean + rep.fitMix.fitted + rep.fitMix.over_capacity, 2)
    assert.ok(rep.perSlide.every((s) => s.fit && typeof s.fit.outcome === 'string'), 'every slide has its fit outcome')
    assert.equal(rep.perSlide[1].fit.outcome, 'clean')
    assert.equal(rep.perSlide[0].fit.outcome, 'fitted', 'the overflowing card is fixed by the fit alone')
    assert.ok(readFileSync(join(out, 'slides', 'ctl', 'p-r1', '1.fitted.html'), 'utf8').includes('data-prism-fit'), 'the patched html is kept')
    assert.ok(rep.fitTier1.slides === 2)
    // every residual is marked over_capacity
    assert.equal(rep.fitTier1.residualNotOverCapacity, 0)
    assert.match(readFileSync(join(out, 'report.md'), 'utf8'), /## Tier 1: the fit alone, offline/)
    // without --fit the same deck reports no fit at all
    const plain = join(dir, 'plain')
    const r2 = spawnSyncNode([join(root, 'deck-visual-baseline.mjs'), 'measure', '--in', join(dir, 'in'), '--doc', 'v2', '--out', plain])
    assert.equal(r2.status, 0, r2.stderr)
    assert.equal(JSON.parse(readFileSync(join(plain, 'report.json'), 'utf8')).sets.ctl.decks[0].fitMix, null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Tier 1 excludes slack-only scores from the geometry denominator', () => {
  const m = deckMetrics([
    fitSlideOf('over_capacity', 1, 1),
    fitSlideOf('fitted', 10, 0),
  ], {})
  assert.deepEqual(m.fitTier1, {
    slides: 2,
    withFinding: 1,
    cleaned: 1,
    residual: 0,
    residualNotOverCapacity: 0,
    residualSlackOnly: 1,
    introduced: 0,
  })
})

test('measure --fit re-fits after replaying a chart at its patched size', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'f5b-chart-replay-'))
  try {
    const dsDir = join(dir, 'in', 'ctl')
    mkdirSync(dsDir, { recursive: true })
    writeFileSync(join(dsDir, 'ds.json'), JSON.stringify({ ds: 'ctl', dsHash: 'h', source: 'x', name: 'x' }))
    writeFileSync(join(dsDir, 'template.json'), JSON.stringify({ id: 1, name: 'x', primaryColor: '#123456', secondaryColor: '#345678', accentColor: '#c05a1e', backgroundColor: '#ffffff', headingFont: 'Georgia', bodyFont: 'Georgia', fontAssets: [] }))
    const fixture = JSON.parse(readFileSync(join(root, 'fixtures/deck-baseline/golden/pt-bar-chart-r1.json'), 'utf8'))
    writeFileSync(join(dsDir, 'pt-bar-chart-r1.json'), JSON.stringify({ id: fixture.id, run: 1, ds: 'ctl', lang: fixture.lang, expectedSlides: fixture.expectedSlides, kind: fixture.kind, slides: fixture.slides }))
    const out = join(dir, 'out')
    const r = spawnSyncNode([join(root, 'deck-visual-baseline.mjs'), 'measure', '--in', join(dir, 'in'), '--doc', 'v2', '--out', out, '--fit'])
    assert.equal(r.status, 0, r.stderr)
    const deck = JSON.parse(readFileSync(join(out, 'report.json'), 'utf8')).sets.ctl.decks[0]
    const targetRules = new Set(['text_overflow', 'out_of_bounds', 'text_overlap'])
    // every slide that still has a target finding AFTER the last pass, whatever its outcome (an over_capacity slide is not exempt: a stale first-pass verdict must not hide it)
    const dirty = deck.perSlide.filter((slide) => slide.findings.some((finding) => targetRules.has(finding.rule)))
    // a final finding is a residual only when the LAST pass saw it too: its fit score is above 0 and the outcome is over_capacity (never 'fitted'/'clean')
    const stale = dirty
      .filter((slide) => !(slide.fit.outcome === 'over_capacity' && slide.fit.after > 0))
      .map((slide) => ({ index: slide.index, outcome: slide.fit.outcome, before: slide.fit.before, after: slide.fit.after, findings: slide.findings.filter((finding) => targetRules.has(finding.rule)).map((finding) => finding.rule) }))
    assert.deepEqual(stale, [], 'a finding left by the chart redraw must come from a last pass that saw it (over_capacity with after > 0)')
    // and the Tier 1 counts must carry them: every dirty slide is a residual or introduced, never counted clean
    assert.equal(deck.fitTier1.residual + deck.fitTier1.introduced, dirty.length, 'dirty slides are residual or introduced in the Tier 1 counts')
    assert.equal(deck.fitTier1.cleaned, deck.perSlide.filter((slide) => slide.fit.pre > 0).length - deck.fitTier1.residual, 'cleaned = slides with a pre-fit finding minus the residual')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('MODEL_LIMITS mirror the app: max_tokens of the benchmark model (server/llm.ts) and MAX_ROUNDS of the tool loop (server/domains/chat/modelToolLoop.ts)', () => {
  const root = dirname(dirname(fileURLToPath(import.meta.url)))
  const llm = readFileSync(join(root, 'server/llm.ts'), 'utf8')
  const row = llm.split('\n').find((l) => l.includes("id: 'databricks-claude-sonnet-5-5'"))
  assert.equal(Number(/maxOut:\s*(\d+)/.exec(row)[1]), MODEL_LIMITS.maxOutTokens)
  assert.equal(Number(/const MAX_ROUNDS = (\d+)/.exec(readFileSync(join(root, 'server/domains/chat/modelToolLoop.ts'), 'utf8'))[1]), MODEL_LIMITS.maxRounds)
})

test('CapGate: cumulative spend across ALL in-flight decks plus the settled spend aborts every request at the cap', () => {
  const guard = new BudgetGuard({ capUsd: 10 })
  const gate = new CapGate({ capUsd: 10, guard })
  const mk = () => ({ ac: new AbortController(), meter: new TurnMeter({ allowanceUsd: 100 }) })
  const a = mk(), b = mk(), c = mk()
  const ha = gate.open(a.meter, a.ac), hb = gate.open(b.meter, b.ac), hc = gate.open(c.meter, c.ac)
  guard.add(2) // a settled deck
  assert.equal(gate.watch(ha, { type: 'usage', usage: { prompt_tokens: 1_500_000, completion_tokens: 0 } }, 0), false, '2 + 3 < 10')
  assert.equal(gate.watch(hb, { type: 'usage', usage: { prompt_tokens: 1_500_000, completion_tokens: 0 } }, 0), false, '2 + 3 + 3 < 10')
  assert.ok(![a, b, c].some((x) => x.ac.signal.aborted))
  assert.equal(gate.watch(hc, { type: 'usage', usage: { prompt_tokens: 1_500_000, completion_tokens: 0 } }, 0), true, '2 + 9 >= 10 across three decks, none of them over its own share')
  assert.ok([a, b, c].every((x) => x.ac.signal.aborted), 'every in-flight request is aborted, not only the one that crossed')
  const late = mk()
  gate.open(late.meter, late.ac)
  assert.equal(late.ac.signal.aborted, true, 'a deck that opens after the cap was hit is aborted at once')
})

test('fitLoop paints the chart replay before the second fit, and the final result is the last pass (QA r2)', async () => {
  const events = []
  let pass = 0
  const fitModule = {
    stampForFit: (html) => {
      events.push(`stamp:${html}`)
      return `stamped(${html})`
    },
    applyFitPatch: (html, result) => {
      events.push(`patch:${result.patch.length}`)
      return result.patch.length ? `${html}|chart-height` : html
    },
    fitInPage: async () => {
      events.push(`fit:${pass + 1}`)
      const current = pass++
      return current === 0
        ? { scale: 0.94, outcome: 'over_capacity', steps: 3, before: 60, after: 0, patch: [{ pf: 'chart', attrs: { 'data-h': '360' }, style: {} }] }
        : { scale: 1, outcome: 'clean', steps: 1, before: 0, after: 0, patch: [] }
    },
  }
  const hook = await loadFitHook(async () => fitModule)
  const result = await hook.fitLoop('raw', { fontAssets: [{}] }, async (html) => events.push(`paint:${html}`), {}, async () => events.push('pre'))
  assert.deepEqual(events, [
    'stamp:raw', 'paint:stamped(raw)', 'pre', 'fit:1', 'patch:1',
    'stamp:stamped(raw)|chart-height', 'paint:stamped(stamped(raw)|chart-height)', 'fit:2', 'patch:0',
  ])
  assert.equal(result.fit.steps, 4)
  assert.equal(result.fit.before, 60)
  assert.equal(result.fit.after, 0)
  assert.equal(result.fit.outcome, 'fitted')
  assert.match(result.html, /chart-height/)
})

test('offline fitLoop replays a width-only chart patch before the second fit (F4 parity)', async () => {
  const paints = []
  let pass = 0
  const fitModule = {
    stampForFit: (html) => html,
    applyFitPatch: (html, result) => result.patch.length ? `${html}|chart-width` : html,
    fitInPage: async () => pass++ === 0
      ? { scale: 1, outcome: 'fitted', steps: 1, before: 1, after: 0, patch: [{ pf: 'chart', attrs: { 'data-w': '680' }, style: {} }] }
      : { scale: 1, outcome: 'clean', steps: 1, before: 0, after: 0, patch: [] },
  }
  const hook = await loadFitHook(async () => fitModule)
  await hook.fitLoop('raw', { fontAssets: [{}] }, async (html) => paints.push(html), {}, async () => {})
  assert.deepEqual(paints, ['raw', 'raw|chart-width'], 'width-only sizing follows the same redraw pass as height sizing')
})

test('a finding the chart redraw leaves is the last pass\'s verdict: over_capacity, counted as residual, never clean (QA r2)', async () => {
  let pass = 0
  const fitModule = {
    stampForFit: (html) => html,
    applyFitPatch: (html, result) => (result.patch.length ? `${html}|h` : html),
    fitInPage: async () => (pass++ === 0
      // pass 1 measured the chart box only approximately and called the slide fitted and clean
      ? { scale: 1, outcome: 'fitted', steps: 2, before: 60, after: 0, patch: [{ pf: 'chart', attrs: { 'data-h': '300' }, style: {} }] }
      // pass 2 sees the REAL redraw at that size: the overlap is still there and nothing more can be done
      : { scale: 0.64, outcome: 'over_capacity', steps: 5, before: 60, after: 20, patch: [] }),
  }
  const hook = await loadFitHook(async () => fitModule)
  const { fit } = await hook.fitLoop('raw', { fontAssets: [{}] }, async () => {}, {}, async () => {})
  assert.equal(fit.outcome, 'over_capacity', 'the outcome is the last pass, not the first pass\'s "fitted"')
  assert.equal(fit.after, 20)
  assert.equal(fit.before, 60, 'before stays the first pass\'s')
  // and the Tier 1 count: the final lint still sees the overlap, so the slide is a residual that is over_capacity, not a clean one
  const m = deckMetrics([{ html: 'x', m: slideMetrics(report([finding('text_overlap')])), fit: { outcome: fit.outcome, scale: fit.scale, before: fit.before, after: fit.after, pre: 1 } }], {})
  assert.deepEqual(m.fitTier1, { slides: 1, withFinding: 1, cleaned: 0, residual: 1, residualNotOverCapacity: 0, residualSlackOnly: 0, introduced: 0 })
})

// ---- S1: blocking and advisory (DS-native) findings are reported apart (design-deck-generation §14.2 D-T1)

const adv = (rule, severity = 'warn') => ({ ...finding(rule, severity), detail: { advisory: 'ds_native' } })

test('slideMetrics counts DS-native findings apart: advisory ones leave the blocking buckets, errors and warns', () => {
  const m = slideMetrics(report([finding('text_too_small', 'warn'), adv('text_too_small'), adv('text_too_small'), finding('contrast'), adv('contrast', 'error')]))
  assert.equal(m.textTooSmall, 1, 'blocking only')
  assert.equal(m.advisoryTextTooSmall, 2)
  assert.equal(m.contrast, 1)
  assert.equal(m.advisoryContrast, 1)
  assert.equal(m.errors, 1)
  assert.equal(m.warns, 1)
  for (const k of ['advisoryContrast', 'advisoryTextTooSmall']) assert.ok(METRIC_KEYS.includes(k), k)
})

test('a slide with only advisory findings has no blocking geometry, no contrast cause and a clean error count', () => {
  const s = { html: 'x', m: slideMetrics(report([adv('text_too_small'), adv('contrast', 'error')])) }
  const d = deckMetrics([s])
  assert.equal(d.geometryFindings, 0)
  assert.equal(d.geometrySlides, 0)
  assert.equal(d.zeroErrors, true)
  assert.equal(d.reviewIncomplete.total, 0)
  assert.equal(d.advisoryTextTooSmall, 1)
  assert.equal(d.advisoryContrast, 1)
})

test('the report carries the advisory rows beside the blocking ones, never hidden', () => {
  const s = { html: 'x', m: slideMetrics(report([adv('text_too_small'), finding('text_too_small', 'warn')])) }
  const md = renderReport({ doc: 'v2', model: 'm', generatedAt: 'x', sets: { ctl: { dsHash: 'h', decks: [{ id: 'p', run: 1, ...deckMetrics([s]) }] } } })
  assert.match(md, /Text too small \(blocking\)/)
  assert.match(md, /Text too small, DS-native \(advisory\)/)
  assert.match(md, /Contrast, DS-native \(advisory\)/)
})

test('rejected counts are read from the review summary when the slides carry none', () => {
  const rev = { tailMs: 1, summary: { checked: 2, fixed: 0, issues: 0, skipped: 0, remaining: {}, rejected: { not_better: 1, numbers_changed: 2 } }, slides: { 0: { state: 'passed', fixes: 0 }, 1: { state: 'passed', fixes: 0 } } }
  const m = deckMetrics([{ html: 'x', m: slideMetrics(report([])) }], { review: rev })
  assert.deepEqual(m.reviewRejected, { not_better: 1, numbers_changed: 2 })
  assert.equal(m.reviewGuardViolations, 2)
})

test('measure wires the DS baseline into the lint (and --no-ds-baseline turns it off)', () => {
  const src = readFileSync(join(root, 'deck-visual-baseline.mjs'), 'utf8')
  assert.match(src, /dsBaselineOf\(tpl\)/)
  assert.match(src, /dsBaseline/)
  assert.match(src, /--no-ds-baseline/)
})

// ---- S2: the review's advisory count is reported per deck (design-deck-generation §14.4)

test('S2: reviewAdvisory is read from the review summary (null: no review ran, never a fake 0); advisory is not a remaining finding', () => {
  const rev = (extra) => ({ tailMs: 1, summary: { checked: 2, fixed: 0, issues: 0, skipped: 0, remaining: {}, ...extra }, slides: { 0: { state: 'passed', fixes: 0 }, 1: { state: 'passed', fixes: 0 } } })
  const slides = [{ html: 'x', m: slideMetrics(report([])) }]
  assert.equal(deckMetrics(slides, { review: rev({ advisory: 5 }) }).reviewAdvisory, 5)
  assert.equal(deckMetrics(slides, { review: rev({}) }).reviewAdvisory, 0)
  assert.equal(deckMetrics(slides, {}).reviewAdvisory, null)
  assert.equal(deckMetrics(slides, { review: rev({ advisory: 5 }) }).reviewOutcome, 'passed')
})

test('S2: the per-deck table has an advisory column (lint-measured DS-native items + the review summary)', () => {
  const s = { html: 'x', m: slideMetrics(report([adv('text_too_small'), adv('contrast')])) }
  const rev = { tailMs: 1, summary: { checked: 1, fixed: 0, issues: 0, skipped: 0, remaining: {}, advisory: 2 }, slides: { 0: { state: 'passed', fixes: 0 } } }
  const md = renderReport({ doc: 'v2', model: 'm', generatedAt: 'x', sets: { ctl: { dsHash: 'h', decks: [{ id: 'p', run: 1, ...deckMetrics([s], { review: rev }) }] } } })
  const header = md.split('\n').find((l) => l.startsWith('| DS | prompt | run'))
  assert.match(header, /\| advisory \|/)
  const row = md.split('\n').find((l) => l.startsWith('| ctl | p | 1 |'))
  assert.match(row, /\| 2 \/ 2 \|/, 'measured 2 / review 2')
})

// ---- S11 + S7b + H1 (deck Stage 1.5): the harness reads the server's vision verdicts and zero-filled counters --------------------------------------------

const slOf = (inc, f = []) => ({ html: '<section>x</section>', m: slideMetrics(report(f, {}, inc)) })
const reviewOf = (verdicts, summary = { checked: 3, fixed: 0, issues: 0, skipped: 0, remaining: {}, mode: 'full' }) => ({
  summary,
  slides: Object.fromEntries(verdicts.map((v, i) => [i, { state: 'passed', fixes: 0, ...(v ? { vision: v } : {}) }])),
})

test('H1: axe-incomplete contrast is `contrast_by_vision` when the slide vision verdict is ok, `contrast_unverified` otherwise', () => {
  const slides = [slOf(11), slOf(11), slOf(11), slOf(11), slOf(0)]
  const c = reviewIncompleteCauses(slides, { review: reviewOf(['ok', 'failed', 'skipped', undefined, 'ok']) })
  assert.equal(c.contrast_by_vision, 1, 'only the ok slide is resolved by the vision pass')
  assert.equal(c.contrast_unverified, 3, 'failed, skipped and absent verdicts are unverified')
  assert.equal(c.contrast, 0, 'violations stay `contrast`')
  assert.equal(c.total, 3, 'only contrast_unverified feeds the review-incomplete total')
})

test('H1: violations still count as `contrast` whatever vision said', () => {
  const c = reviewIncompleteCauses([slOf(0, [finding('contrast')])], { review: reviewOf(['ok']) })
  assert.equal(c.contrast, 1)
  assert.equal(c.total, 1)
})

test('H1: incomplete contrast is classified independently when the same slide also has a contrast violation', () => {
  const c = reviewIncompleteCauses([slOf(3, [finding('contrast')])], { review: reviewOf(['ok']) })
  assert.equal(c.contrast, 1)
  assert.equal(c.contrast_by_vision, 1)
  assert.equal(c.contrast_unverified, 0)
  assert.equal(c.total, 1)
  const u = reviewIncompleteCauses([slOf(3, [finding('contrast')])], { review: reviewOf(['failed']) })
  assert.equal(u.contrast_unverified, 1)
  assert.equal(u.total, 2, 'a violation and an unverified incomplete node are two causes')
})

test('H1: no review at all (offline measure) leaves incomplete contrast unverified, never resolved', () => {
  const c = reviewIncompleteCauses([slOf(5)], {})
  assert.equal(c.contrast_unverified, 1)
  assert.equal(c.contrast_by_vision, 0)
  assert.equal(c.total, 1)
})

test('H1: a deck whose every incomplete slide was seen by vision is not review-incomplete', () => {
  const m = deckMetrics([slOf(11), slOf(13)], { review: reviewOf(['ok', 'ok']) })
  assert.equal(m.reviewIncompleteDeck, false)
  assert.equal(m.reviewIncomplete.contrast_by_vision, 2)
  const bad = deckMetrics([slOf(11), slOf(13)], { review: reviewOf(['ok', 'failed']) })
  assert.equal(bad.reviewIncompleteDeck, true)
})

test('collectTurn keeps the per-slide vision verdict and axe-incomplete count of the terminal event', () => {
  const turn = collectTurn([
    { t: 1, event: { type: 'deck_slide_review', index: 0, state: 'checking' } },
    { t: 2, event: { type: 'deck_slide_review', index: 0, state: 'passed', vision: 'failed', contrastIncomplete: 6 } },
    { t: 3, event: { type: 'deck_slide_review', index: 1, state: 'passed' } },
  ])
  assert.equal(turn.review.slides[0].vision, 'failed')
  assert.equal(turn.review.slides[0].contrastIncomplete, 6)
  assert.equal('vision' in turn.review.slides[1], false, 'an event with no verdict leaves it absent')
})

test('H1: vision `failed` is reported per deck from the events, else the summary; null when the run has no data', () => {
  assert.equal(deckMetrics([slOf(0)], { review: reviewOf(['ok', 'failed', 'failed']) }).reviewVisionFailed, 2)
  const fromSummary = deckMetrics([slOf(0)], { review: { summary: { checked: 2, fixed: 0, issues: 0, skipped: 0, remaining: {}, mode: 'full', vision: { ok: 1, issues: 0, skipped: 0, failed: 1 } }, slides: {} } })
  assert.equal(fromSummary.reviewVisionFailed, 1)
  assert.equal(deckMetrics([slOf(0)], {}).reviewVisionFailed, null, 'no review: not measured, never 0')
  assert.equal(deckMetrics([slOf(0)], { review: reviewOf([undefined]) }).reviewVisionFailed, null, 'a review with no verdict anywhere: not measured')
})

test('S7b: a zero-filled summary.rejected is a measured 0; an absent one stays "not measured"', async () => {
  const { REJECT_REASONS } = await import('../server/deckReviewReasons.ts')
  const zero = Object.fromEntries(REJECT_REASONS.map((r) => [r, 0]))
  const m = deckMetrics([slOf(0)], { review: { summary: { checked: 1, fixed: 0, issues: 0, skipped: 0, remaining: {}, mode: 'full', rejected: zero }, slides: {} } })
  assert.deepEqual(m.reviewRejected, zero)
  assert.equal(m.reviewGuardViolations, 0)
  const none = deckMetrics([slOf(0)], { review: { summary: { checked: 1, fixed: 0, issues: 0, skipped: 0, remaining: {}, mode: 'full' }, slides: {} } })
  assert.equal(none.reviewRejected, null)
  assert.equal(none.reviewGuardViolations, null)
})

test('H1: the report shows the new causes and the failed vision count, and "not measured" where absent', () => {
  const inc = { geometry: 0, contrast: 0, contrast_by_vision: 4, contrast_unverified: 1, asset: 0, skipped: 0, total: 1 }
  const sets = { ctl: { dsHash: 'abc', decks: [deckOf({ reviewIncomplete: inc, reviewIncompleteDeck: true, reviewVisionFailed: 2 }), deckOf({ reviewVisionFailed: null })] } }
  const md = renderReport({ doc: 'v2', model: 'm', generatedAt: 'x', sets })
  assert.match(md, /contrast by vision/i)
  assert.match(md, /contrast unverified/i)
  assert.match(md, /Vision failed[^\n]*\b2\b/)
})
