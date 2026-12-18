// F1 (deck quality bar, 2.0.0): the review loop is no longer blind to its own refusals. Every path that throws a fix candidate away counts under a reason in
// `SlideReview.rejected`, the `deck_review` span carries the totals (`rejected_<reason>`) and each refusal leaves ONE warn log with the reason only. A stop by
// budget or cancel is carried in the summary (`stop`), and `out_of_bounds` is grouped by its nearest block ancestor in the summary (the lint still lists nodes).
//   node --test server/deckReview.rejections.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { trace } from '@opentelemetry/api'
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base'
import { createBudget, createDeckReviewer, errTag, DEFAULT_LIMITS, REJECT_REASONS, reviewDeps, reviewEventOf, reviewSlide, sealReview, summarizeReviews } from './deckReview.ts'
import { logger, setLogWriter } from './log.ts'

type Loose = any

// S7b: a review that ran zero-fills every reason of the summary's `rejected`
const ZERO = Object.fromEntries(REJECT_REASONS.map((r) => [r, 0]))

const slide = (body: string) => `<section class="slide">${body}</section>`
const BASE = slide('<h2>Receita cresceu 12%</h2><p>Meta de 2026: R$ 4,5 mi em 3 regiões</p><p>Margem estável e caixa saudável no trimestre</p>')
const finding = (rule: string, severity: 'error' | 'warn' = 'error', path = 'section>p', text = 'x') => ({ rule, severity, path, text, box: { x: 0, y: 0, w: 10, h: 10 }, detail: {} })
const report = (...f: Loose[]) => ({ v: 1, stage: { w: 1280, h: 720 }, findings: f, metrics: { textElements: 3, colorDecls: 0, tokenColorDecls: 0, rawColorDecls: 0, foreignFonts: 0, adherence: 1 }, contrastIncomplete: 0, ms: 1, work: 1 })
const brief = { kind: 'content', headline: 'Receita cresceu 12%', content: 'Meta de 2026: R$ 4,5 mi em 3 regiões' }

function hostOf(reports: (html: string) => Loose, opts: { failOn?: (html: string) => boolean } = {}) {
  return {
    available: async () => true,
    close: async () => {},
    render: async (html: string) => {
      if (opts.failOn?.(html)) throw new Error('boom')
      return { lint: reports(html), png: Buffer.from('PNG'), metrics: { queuedMs: 0, renderMs: 3, requestsBlocked: 0 } }
    },
  } as Loose
}
function depsOf(over: Loose = {}) {
  return {
    host: over.host,
    fix: over.fix ?? (async () => null),
    vision: over.vision ?? null,
    budget: over.budget ?? createBudget({ ...DEFAULT_LIMITS, maxLintFixes: 1 }),
    signal: over.signal ?? new AbortController().signal,
    mode: over.mode ?? 'lint',
    emit: () => {},
  } as Loose
}
const bad = () => hostOf(() => report(finding('text_overflow')))
const run = (over: Loose) => reviewSlide({ html: BASE, brief, index: 0 }, depsOf(over))

// ---- one counter per refusal path -------------------------------------------------------------------------------------------------------------------------

test('budget refusal counts as `budget`', async () => {
  const out = await run({ host: bad(), budget: createBudget({ ...DEFAULT_LIMITS, deckFixCalls: 0 }) })
  assert.deepEqual(out.review.rejected, { budget: 1 })
})

test('an empty fix output counts as `empty`', async () => {
  const out = await run({ host: bad(), fix: async () => ({ html: '', usage: null }) })
  assert.deepEqual(out.review.rejected, { empty: 1 })
})

test('an output with no <section> counts as `no_section`', async () => {
  const out = await run({ host: bad(), fix: async () => ({ html: '<div>nada</div>', usage: null }) })
  assert.deepEqual(out.review.rejected, { no_section: 1 })
})

test('an output identical to the slide counts as `identical`', async () => {
  const out = await run({ host: bad(), fix: async () => ({ html: BASE, usage: null }) })
  assert.deepEqual(out.review.rejected, { identical: 1 })
})

test('a fix call that throws counts as `fix_failed`', async () => {
  const out = await run({
    host: bad(),
    fix: async () => {
      throw new Error('gateway down')
    },
  })
  assert.deepEqual(out.review.rejected, { fix_failed: 1 })
})

test('a fix call that returns no candidate counts as `fix_failed`', async () => {
  const out = await run({ host: bad(), fix: async () => null })
  assert.deepEqual(out.review.rejected, { fix_failed: 1 })
})

test('a vision budget refusal increments the budget counter without changing the slide outcome', async () => {
  const budget = createBudget({ ...DEFAULT_LIMITS, deckTokens: 1 })
  const out = await run({ host: hostOf(() => report()), budget, mode: 'full', vision: async () => ({ issues: [], usage: null }) })
  assert.equal(out.review.outcome, 'passed')
  assert.deepEqual(out.review.rejected, { budget: 1 })
})

test('a vision-only budget refusal reaches the summary without changing the slide outcome', async () => {
  const budget = createBudget({ ...DEFAULT_LIMITS, deckTokens: 1 })
  const out = await run({ host: hostOf(() => report()), budget, mode: 'full', vision: async () => ({ issues: [], usage: null }) })
  const summary = summarizeReviews([out.review], 'full')
  assert.equal(out.review.outcome, 'passed')
  assert.equal(summary.stop, 'budget')
})

test('cancelling an in-flight vision pass reaches the summary without changing the slide outcome', async () => {
  const controller = new AbortController()
  const out = await run({
    host: hostOf(() => report()),
    mode: 'full',
    signal: controller.signal,
    vision: async () => {
      controller.abort()
      return null
    },
  })
  const summary = summarizeReviews([out.review], 'full')
  assert.equal(out.review.outcome, 'passed')
  assert.equal(summary.stop, 'cancelled')
})

test('a fix-provider error cannot put slide text in logs', async () => {
  const sentinel = 'SENSITIVE_SLIDE_SENTINEL_7f24'
  const html = slide(`<h2>${sentinel}</h2>`)
  const lines: string[] = []
  const previous = setLogWriter((line) => lines.push(line))
  try {
    await reviewSlide(
      { html, brief, index: 0 },
      depsOf({
        host: bad(),
        fix: async () => {
          throw new Error(`provider request failed while processing ${sentinel}`)
        },
      }),
    )
  } finally {
    setLogWriter(previous)
  }
  assert.ok(lines.some((line) => line.includes('fix_failed')), 'the reason-only warning remains present')
  assert.doesNotMatch(lines.join('\n'), new RegExp(sentinel))
})

const WITH_ASSET = slide('<h2>Receita cresceu 12%</h2><img data-ds-asset-id="motif-1" src="data:image/png;base64,AA=="><p>Meta de 2026: R$ 4,5 mi em 3 regiões</p>')
const guards: Array<[string, string, string]> = [
  ['numbers_dropped', BASE, slide('<h2>Receita cresceu</h2><p>Meta de 2026: R$ 4,5 mi em 3 regiões</p><p>Margem estável e caixa saudável no trimestre</p>')],
  ['numbers_invented', BASE, BASE.replace('Margem estável', 'Margem 99 estável')],
  ['text_drift', BASE, slide('<h2>Receita cresceu 12%</h2><p>Meta de 2026: R$ 4,5 mi em 3 regiões</p><p>Totalmente outro assunto sobre pessoas contratadas e outras coisas</p>')],
  ['remote_image', BASE, BASE.replace('<p>Margem', '<img src="https://evil.example/x.png"><p>Margem')],
  ['unsafe', BASE, BASE.replace('<h2>', '<h2 onclick="x()">')],
  ['asset_dropped', WITH_ASSET, BASE],
  ['asset_invented', BASE, WITH_ASSET],
]
for (const [reason, before, after] of guards) {
  test(`a candidate the content guard refuses as ${reason} counts as \`${reason}\``, async () => {
    const out = await reviewSlide({ html: before, brief, index: 0 }, depsOf({ host: bad(), fix: async () => ({ html: after, usage: null }) }))
    assert.deepEqual(out.review.rejected, { [reason]: 1 })
  })
}

test('a candidate whose render fails counts as `render_failed`', async () => {
  const CAND = BASE.replace('<h2>', '<h2 style="font-size:30px">')
  const out = await run({ host: hostOf(() => report(finding('text_overflow')), { failOn: (h) => h === CAND }), fix: async () => ({ html: CAND, usage: null }) })
  assert.deepEqual(out.review.rejected, { render_failed: 1 })
})

test('a candidate that renders but is not better counts as `not_better`', async () => {
  const CAND = BASE.replace('<h2>', '<h2 style="font-size:30px">')
  const out = await run({ host: bad(), fix: async () => ({ html: CAND, usage: null }) })
  assert.deepEqual(out.review.rejected, { not_better: 1 })
})

test('a vision fix that is worse counts as `vision_not_better`, apart from the lint rounds', async () => {
  const CAND = BASE.replace('<h2>', '<h2 style="font-size:30px">')
  const host = hostOf((h) => (h === BASE ? report() : report(finding('text_overflow'))))
  const out = await run({ host, mode: 'full', fix: async () => ({ html: CAND, usage: null }), vision: async () => ({ issues: [{ rule: 'contrast', severity: 'high' }], usage: null }) })
  assert.deepEqual(out.review.rejected, { vision_not_better: 1 })
})

test('an accepted candidate and a clean slide record no refusal', async () => {
  const FIXED = BASE.replace('<h2>', '<h2 style="font-size:30px">')
  const fixed = await run({ host: hostOf((h) => (h === BASE ? report(finding('text_overflow')) : report())), fix: async () => ({ html: FIXED, usage: null }) })
  assert.equal(fixed.review.rejected, undefined)
  const clean = await run({ host: hostOf(() => report()) })
  assert.equal(clean.review.rejected, undefined)
})

test('two rounds count twice', async () => {
  const out = await reviewSlide({ html: BASE, brief, index: 0 }, depsOf({ host: bad(), budget: createBudget(DEFAULT_LIMITS), fix: async () => ({ html: '', usage: null }) }))
  assert.deepEqual(out.review.rejected, { empty: 2 })
})

// ---- telemetry and logs: the reason, never the text -------------------------------------------------------------------------------------------------------

test('the deck_review span carries rejected_<reason> totals and one warn per refusal carries the reason only, no slide text', async () => {
  const SECRET = 'ZZ-SECRET-SLIDE-TEXT'
  const exporter = new InMemorySpanExporter()
  const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
  trace.disable()
  assert.ok(trace.setGlobalTracerProvider(provider))
  const logged: string[] = []
  const orig: Record<string, unknown> = {}
  for (const k of ['debug', 'info', 'warn', 'error'] as const) {
    orig[k] = (logger as Loose)[k]
    ;(logger as Loose)[k] = (...a: unknown[]) => logged.push(JSON.stringify(a))
  }
  const saved = reviewDeps.getHost
  const html = (n: number) => slide(`<h2>${SECRET} ${n}</h2><p>corpo ${n}</p>`)
  reviewDeps.getHost = async () => hostOf(() => report(finding('text_overflow', 'error', 'section>p', SECRET))) as Loose
  try {
    const r = await createDeckReviewer({ token: 't', model: 'm', env: { DECK_VISUAL_REVIEW: 'check', DECK_REVIEW_LINT_FIXES: '1', DECK_REVIEW_MAX_TOKENS: '1' } })
    assert.ok(r)
    for (let i = 0; i < 2; i++) await r.reviewSlide(html(i), { kind: 'content', headline: `${SECRET} ${i}` } as Loose, i, () => {})
    r.summary()
    await provider.forceFlush()
    const span = exporter.getFinishedSpans().find((s) => s.name === 'deck_review')
    assert.ok(span)
    // a 1-token deck budget refuses every fix before any model call (no gateway is touched): a counted refusal
    assert.equal(span.attributes.rejected_budget, 2)
    assert.ok(!JSON.stringify(span.attributes).includes(SECRET))
    const warns = logged.filter((l) => /budget/.test(l))
    assert.equal(warns.length, 2, 'one warn per refused candidate')
    assert.ok(!logged.join('\n').includes(SECRET))
  } finally {
    reviewDeps.getHost = saved
    for (const k of Object.keys(orig)) (logger as Loose)[k] = orig[k]
    trace.disable()
  }
})

// ---- the stop reason in the summary -----------------------------------------------------------------------------------------------------------------------

const rev = (index: number, over: Loose = {}) => ({ index, outcome: 'issues', before: {}, after: { text_overflow: 1 }, vision: 'skipped', fixCalls: 0, renderMs: 1, ...over })

test('the summary carries the stop reason: budget, else cancelled, else none', () => {
  assert.equal((summarizeReviews([rev(0), rev(1, { reason: 'budget' })] as Loose, 'lint') as Loose).stop, 'budget')
  assert.equal((summarizeReviews([rev(0, { reason: 'cancelled' })] as Loose, 'lint') as Loose).stop, 'cancelled')
  assert.equal((summarizeReviews([rev(0, { reason: 'cancelled' }), rev(1, { outcome: 'skipped', reason: 'budget' })] as Loose, 'lint') as Loose).stop, 'budget')
  assert.equal((summarizeReviews([rev(0)] as Loose, 'lint') as Loose).stop, undefined)
  // a slide skipped for another reason is not a stop
  assert.equal((summarizeReviews([rev(0, { outcome: 'skipped', reason: 'render_failed' })] as Loose, 'lint') as Loose).stop, undefined)
})

test('a deck that ran out of budget says so end to end (reviewSlide → summary)', async () => {
  const out = await run({ host: bad(), budget: createBudget({ ...DEFAULT_LIMITS, deckFixCalls: 0 }) })
  assert.equal(out.review.reason, 'budget')
  assert.equal((summarizeReviews([out.review], 'lint') as Loose).stop, 'budget')
})

// ---- out_of_bounds grouped by its nearest block ancestor --------------------------------------------------------------------------------------------------

const oob = (path: string, text = 't') => finding('out_of_bounds', 'error', path, text)
const withFindings = (findings: Loose[]) => rev(0, { after: { out_of_bounds: findings.length }, findings: findings.map((f) => ({ rule: f.rule, text: f.text, path: f.path })) })

test('a column overflowing below the fold shows ONE grouped finding, not one per node', () => {
  const col = ['section>div:nth-child(2)>p:nth-child(1)', 'section>div:nth-child(2)>p:nth-child(2)', 'section>div:nth-child(2)>p:nth-child(3)', 'section>div:nth-child(2)>ul>li:nth-child(1)']
  const s = summarizeReviews([withFindings(col.slice(0, 3).map((p) => oob(p)))] as Loose, 'lint') as Loose
  assert.deepEqual(s.remaining, { out_of_bounds: 1 })
  assert.equal(s.findings.length, 1)
  assert.equal(s.findings[0].rule, 'out_of_bounds')
  // the list items of one <ul> are one group; the <p>s of the div another
  const s2 = summarizeReviews([withFindings(col.map((p) => oob(p)))] as Loose, 'lint') as Loose
  assert.equal(s2.remaining.out_of_bounds, 2)
})

test('nodes under different blocks stay separate groups; inline tags group with their block', () => {
  const s = summarizeReviews([withFindings([oob('section>div:nth-child(1)>p'), oob('section>div:nth-child(2)>p'), oob('section>div:nth-child(2)>p>span'), oob('section>div:nth-child(2)>p>span>b')])] as Loose, 'lint') as Loose
  assert.equal(s.remaining.out_of_bounds, 2)
  assert.equal(s.findings.length, 2)
})

test('other rules are never grouped, and a finding without a path counts as itself', () => {
  const r = rev(0, { after: { text_overflow: 2, out_of_bounds: 2 }, findings: [{ rule: 'text_overflow', text: 'a', path: 'section>div>p' }, { rule: 'text_overflow', text: 'b', path: 'section>div>p' }, { rule: 'out_of_bounds', text: 'c' }, { rule: 'out_of_bounds', text: 'd' }] })
  const s = summarizeReviews([r] as Loose, 'lint') as Loose
  assert.equal(s.remaining.text_overflow, 2)
  assert.equal(s.remaining.out_of_bounds, 2)
  assert.equal(s.findings.length, 4)
})

test('the slide chip count is grouped too, while the lint report and review.after keep the nodes', async () => {
  const nodes = ['section>div>p:nth-child(1)', 'section>div>p:nth-child(2)', 'section>div>p:nth-child(3)']
  const events: Array<{ s: string; x?: Record<string, unknown> }> = []
  const d = depsOf({ host: hostOf(() => report(...nodes.map((p) => oob(p)))) })
  d.emit = (s: string, x?: Record<string, unknown>) => events.push({ s, x })
  const out = await reviewSlide({ html: BASE, brief, index: 0 }, d)
  assert.equal(out.review.after.out_of_bounds, 3, 'the lint truth is per node')
  assert.deepEqual(events.at(-1)!.x?.counts, { out_of_bounds: 1 })
})

// ---- error paths never log provider text ------------------------------------------------------------------------------------------------------------------

test('a vision-provider error, and an error with a status, log a class or code only', async () => {
  const sentinel = 'SENSITIVE_SLIDE_SENTINEL_7f24'
  const lines: string[] = []
  const previous = setLogWriter((line) => lines.push(line))
  try {
    await run({
      host: hostOf(() => report()),
      mode: 'full',
      vision: async () => {
        throw Object.assign(new Error(`vision failed on ${sentinel}`), { status: 502 })
      },
    })
    await run({
      host: bad(),
      fix: async () => {
        throw Object.assign(new Error(`bad ${sentinel}`), { name: `Bad ${sentinel}`, status: 429 })
      },
    })
  } finally {
    setLogWriter(previous)
  }
  const all = lines.join('\n')
  assert.match(all, /vision call failed \(reason=other Error 502\)/)
  assert.match(all, /fix call failed \(Error 429\)/, 'a hostile error name falls back to the class "Error"')
  assert.doesNotMatch(all, new RegExp(sentinel))
})

test('errTag: the name and a status or code, nothing else', () => {
  assert.equal(errTag(new TypeError('secret')), 'TypeError')
  assert.equal(errTag(Object.assign(new Error('x'), { code: 'ECONNRESET' })), 'Error ECONNRESET')
  assert.equal(errTag('a string with secret'), 'Error')
  assert.equal(errTag(null), 'Error')
})

test('errTag sanitizes hostile names, including identifier-shaped slide text', () => {
  const sentinel = 'SENSITIVE_SLIDE_SENTINEL_7f24'
  for (const name of [sentinel, 'x'.repeat(100), `line one\n${sentinel}`]) {
    assert.equal(errTag(Object.assign(new Error(sentinel), { name })), 'Error')
  }
})

test('render-host acquisition errors do not log slide text from hostile names', async () => {
  const sentinel = 'SENSITIVE_SLIDE_SENTINEL_7f24'
  const lines: string[] = []
  const previousWriter = setLogWriter((line) => lines.push(line))
  const previousGetHost = reviewDeps.getHost
  try {
    reviewDeps.getHost = async () => {
      throw Object.assign(new Error(`host failed: ${sentinel}`), { name: sentinel })
    }
    const reviewer = await createDeckReviewer({ token: 'unused', model: 'databricks-claude-haiku-5-5', env: { DECK_VISUAL_REVIEW: 'check' } })
    assert.ok(reviewer)
    await reviewer.reviewSlide(slide(`<h2>${sentinel}</h2>`), { kind: 'content' }, 0, () => {})
  } finally {
    reviewDeps.getHost = previousGetHost
    setLogWriter(previousWriter)
  }
  assert.ok(lines.some((line) => line.includes('no render host')))
  assert.doesNotMatch(lines.join('\n'), new RegExp(sentinel))
})

test('unexpected slide-review errors do not log slide text from hostile names', async () => {
  const sentinel = 'SENSITIVE_SLIDE_SENTINEL_7f24'
  const lines: string[] = []
  const previousWriter = setLogWriter((line) => lines.push(line))
  const previousGetHost = reviewDeps.getHost
  try {
    reviewDeps.getHost = async () => hostOf(() => report())
    const reviewer = await createDeckReviewer({ token: 'unused', model: 'databricks-claude-haiku-5-5', env: { DECK_VISUAL_REVIEW: 'check' } })
    assert.ok(reviewer)
    await reviewer.reviewSlide(slide(`<h2>${sentinel}</h2>`), { kind: 'content' }, 0, (state) => {
      if (state === 'checking') throw Object.assign(new Error(`review failed: ${sentinel}`), { name: sentinel })
    })
  } finally {
    reviewDeps.getHost = previousGetHost
    setLogWriter(previousWriter)
  }
  assert.ok(lines.some((line) => line.includes('slide review failed')))
  assert.doesNotMatch(lines.join('\n'), new RegExp(sentinel))
})

test('fix-provider errors do not log slide text from identifier-shaped names', async () => {
  const sentinel = 'SENSITIVE_SLIDE_SENTINEL_7f24'
  const lines: string[] = []
  const previousWriter = setLogWriter((line) => lines.push(line))
  try {
    await run({
      host: bad(),
      fix: async () => {
        throw Object.assign(new Error(`provider failed: ${sentinel}`), { name: sentinel })
      },
    })
  } finally {
    setLogWriter(previousWriter)
  }
  assert.ok(lines.some((line) => line.includes('fix call failed')))
  assert.doesNotMatch(lines.join('\n'), new RegExp(sentinel))
})

test('vision-provider errors do not log slide text from identifier-shaped names', async () => {
  const sentinel = 'SENSITIVE_SLIDE_SENTINEL_7f24'
  const lines: string[] = []
  const previousWriter = setLogWriter((line) => lines.push(line))
  try {
    await run({
      host: hostOf(() => report()),
      mode: 'full',
      vision: async () => {
        throw Object.assign(new Error(`vision failed: ${sentinel}`), { name: sentinel })
      },
    })
  } finally {
    setLogWriter(previousWriter)
  }
  assert.ok(lines.some((line) => line.includes('vision call failed')))
  assert.doesNotMatch(lines.join('\n'), new RegExp(sentinel))
})

// ---- S7: the counts leave the server ----------------------------------------------------------------------------------------------------------------------
// The terminal `deck_slide_review` event carries `rejected` (counts by reason), `summarizeReviews` sums it into `DeckReviewSummary.rejected`, and `sealReview`
// keeps it. Counts only: never slide or model text.

test('S7: the terminal slide event carries the per-reason counts of refused fixes', async () => {
  const events: Array<[string, Loose]> = []
  const d = depsOf({ host: bad(), fix: async () => ({ html: '', usage: null }) })
  d.emit = (state: string, extra?: Loose) => events.push([state, extra])
  await reviewSlide({ html: BASE, brief, index: 0 }, d)
  const terminal = events.find(([s]) => s === 'issues')
  assert.deepEqual(terminal?.[1].rejected, { empty: 1 })
  assert.ok(!events.some(([s, x]) => s !== 'issues' && x?.rejected), 'only the terminal event carries it')
})

test('S7: a slide with no refusals carries no `rejected` key on its event', async () => {
  const events: Array<[string, Loose]> = []
  const d = depsOf({ host: hostOf(() => report()) })
  d.emit = (state: string, extra?: Loose) => events.push([state, extra])
  await reviewSlide({ html: BASE, brief, index: 0 }, d)
  assert.ok(events.every(([, x]) => !x || !('rejected' in x)))
})

test('S7: reviewEventOf passes `rejected` through as counts, and only counts', () => {
  const ev = reviewEventOf(2, 'issues', { rejected: { empty: 2, not_better: 1, evil: 'SECRET text', neg: -1 } }) as Loose
  assert.deepEqual(ev.rejected, { empty: 2, not_better: 1 })
  assert.doesNotMatch(JSON.stringify(ev), /SECRET/)
  assert.ok(!('rejected' in (reviewEventOf(0, 'passed') as Loose)))
})

test('S7: rejected counts drop non-reason and prototype keys plus invalid numbers', () => {
  const rejected = JSON.parse('{"empty":1,"bad-key":2,"constructor":3,"prototype":4,"__proto__":5}') as Loose
  rejected.nan = Number.NaN
  rejected.negative = -1
  const ev = reviewEventOf(2, 'issues', { rejected }) as Loose
  assert.deepEqual(ev.rejected, { empty: 1 })
})

test('S7: summarizeReviews sums the refusals of every slide into `rejected`', () => {
  const mk = (index: number, rejected?: Loose) => ({ index, outcome: 'issues', before: {}, after: {}, vision: 'ok', fixCalls: 0, renderMs: 1, ...(rejected ? { rejected } : {}) }) as Loose
  const s = summarizeReviews([mk(0, { empty: 1, not_better: 2 }), mk(1), mk(2, { empty: 2 })], 'lint')
  assert.deepEqual(s.rejected, { ...ZERO, empty: 3, not_better: 2 })
  assert.deepEqual(sealReview(s).rejected, { ...ZERO, empty: 3, not_better: 2 })
  assert.deepEqual(summarizeReviews([mk(0)], 'lint').rejected, ZERO, 'a review that ran and refused nothing says 0, not nothing')
  assert.equal(summarizeReviews([], 'off').rejected, undefined, 'no review ran: absent')
})

test('S7: the summary and its seal carry counts, never text', () => {
  const sentinel = 'SENSITIVE_SLIDE_SENTINEL_s7'
  const r = { index: 0, outcome: 'issues', before: {}, after: {}, vision: 'ok', fixCalls: 0, renderMs: 1, rejected: { empty: 1, [sentinel]: 4 } } as Loose
  const sealed = sealReview(summarizeReviews([r], 'lint')) as Loose
  assert.deepEqual(sealed.rejected, { ...ZERO, empty: 1 })
  assert.doesNotMatch(JSON.stringify(sealed), new RegExp(sentinel))
})

test('S7: the reviewer summary carries the counts of budget refusals, and no text', async () => {
  const SECRET = 'SENSITIVE_SLIDE_SENTINEL_s7b'
  const saved = reviewDeps.getHost
  reviewDeps.getHost = async () => hostOf(() => report(finding('text_overflow', 'error', 'section>p', SECRET))) as Loose
  try {
    const r = await createDeckReviewer({ token: 't', model: 'm', env: { DECK_VISUAL_REVIEW: 'check', DECK_REVIEW_LINT_FIXES: '1', DECK_REVIEW_MAX_TOKENS: '1' } })
    assert.ok(r)
    const events: Loose[] = []
    for (let i = 0; i < 2; i++) await r.reviewSlide(slide(`<h2>${SECRET} ${i}</h2><p>corpo ${i}</p>`), { kind: 'content' } as Loose, i, (state, extra) => events.push({ state, extra }))
    const s = r.summary() as Loose
    assert.deepEqual(s.rejected, { ...ZERO, budget: 2 })
    assert.deepEqual(events.filter((e) => e.state === 'issues').map((e) => e.extra.rejected), [{ budget: 1 }, { budget: 1 }])
    assert.ok(!JSON.stringify(s.rejected).includes(SECRET))
  } finally {
    reviewDeps.getHost = saved
  }
})
