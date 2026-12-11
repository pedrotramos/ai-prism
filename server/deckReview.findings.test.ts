// The leftover findings of a review persist with the deck (design-slides §4.5, T8): `meta.review.findings` = [{index, rule, text}], at most 20, the text plain, one line,
// at most 80 characters. They are the user's own content, so they live in the deck's metadata only: telemetry and logs stay counts-only.
//   node --test server/deckReview.findings.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { trace } from '@opentelemetry/api'
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base'
import { createDeckReviewer, reviewDeps, summarizeReviews, createReviewLedger, attachReviews, MAX_REVIEW_FINDINGS } from './deckReview.ts'
import { logger } from './log.ts'

type Loose = any

const SECRET = 'ZZ-SNIPPET-SENTINEL'
const lintFinding = (rule: string, text: string | undefined, severity = 'error') => ({ rule, severity, path: 'section>p', ...(text !== undefined ? { text } : {}), box: { x: 0, y: 0, w: 10, h: 10 }, detail: {} })
const report = (...f: Loose[]) => ({ v: 1, stage: { w: 1280, h: 720 }, findings: f, metrics: { textElements: 3, colorDecls: 0, tokenColorDecls: 0, rawColorDecls: 0, foreignFonts: 0, adherence: 1 }, contrastIncomplete: 0, ms: 1, work: 1 })
const slide = (n: number) => `<section class="slide"><h2>Slide ${n}</h2><p>corpo do slide ${n} com texto suficiente para o checker</p></section>`
const hostWith = (findingsOf: (html: string) => Loose[]) => ({
  available: async () => true,
  render: async (html: string) => ({ lint: report(...findingsOf(html)), metrics: { queuedMs: 0, renderMs: 5, requestsBlocked: 0 } }),
  close: async () => {},
})

async function reviewDeck(findingsOf: (html: string) => Loose[], slides = 3) {
  const saved = reviewDeps.getHost
  reviewDeps.getHost = async () => hostWith(findingsOf) as Loose
  try {
    const r = await createDeckReviewer({ token: 't', model: 'm', env: { DECK_VISUAL_REVIEW: 'check', DECK_REVIEW_LINT_FIXES: '1' } })
    assert.ok(r)
    for (let i = 0; i < slides; i++) await r.reviewSlide(slide(i), { kind: 'content', headline: `Slide ${i}` } as Loose, i, () => {})
    return r.summary() as Loose
  } finally {
    reviewDeps.getHost = saved
  }
}

test('the summary lists the leftover findings: slide index, rule and the element text, in slide order', async () => {
  const s = await reviewDeck((html) => (html.includes('Slide 1') ? [lintFinding('text_overflow', 'Receita cresceu 12%'), lintFinding('contrast', 'Rodapé')] : []))
  assert.deepEqual(s.findings, [
    { index: 1, rule: 'text_overflow', text: 'Receita cresceu 12%' },
    { index: 1, rule: 'contrast', text: 'Rodapé' },
  ])
  assert.deepEqual(s.remaining, { text_overflow: 1, contrast: 1 }, 'the counts are unchanged')
})

test('a clean review carries no findings, and a finding without text still lists its rule', async () => {
  assert.deepEqual((await reviewDeck(() => [])).findings ?? [], [])
  const s = await reviewDeck((html) => (html.includes('Slide 0') ? [lintFinding('spacing', undefined, 'warn')] : []))
  assert.deepEqual(s.findings, [{ index: 0, rule: 'spacing', text: '' }])
})

test('the text is plain, one line, at most 80 characters: no tags, no URLs, whitespace collapsed', async () => {
  const dirty = `  <img src=x onerror=alert(1)>  Veja https://evil.example/p?x=1 \n\n  e   ${'a'.repeat(200)}`
  const s = await reviewDeck((html) => (html.includes('Slide 0') ? [lintFinding('text_overflow', dirty)] : []))
  const t: string = s.findings[0].text
  assert.ok(t.length <= 80, `${t.length}`)
  assert.doesNotMatch(t, /[<>]|https?:|onerror|\n/)
  assert.match(t, /^Veja e a+/)
})

test('at most 20 findings, in slide order, on the reviewer', async () => {
  const s = await reviewDeck(() => [lintFinding('text_overflow', 'a'), lintFinding('contrast', 'b')], 30)
  assert.equal(s.findings.length, MAX_REVIEW_FINDINGS)
  assert.equal(MAX_REVIEW_FINDINGS, 20)
  assert.deepEqual(s.findings.map((f: Loose) => f.index), [...Array(10).keys()].flatMap((i) => [i, i]))
  assert.equal(s.checked, 30)
  assert.equal(s.remaining.text_overflow, 30, 'the counts still cover every slide')
})

test('summarizeReviews caps and cleans whatever the slide reviews carry', () => {
  const reviews = Array.from({ length: 40 }, (_, i) => ({ index: i, outcome: 'issues', before: {}, after: { contrast: 1 }, vision: 'skipped', fixCalls: 0, renderMs: 1, findings: [{ rule: 'contrast', text: `<b>x</b> ${'y'.repeat(300)}` }] }))
  const s = summarizeReviews(reviews as Loose, 'lint') as Loose
  assert.equal(s.findings.length, 20)
  for (const f of s.findings) assert.ok(f.text.length <= 80 && !/[<>]/.test(f.text))
})

test('the cap holds where the summary is attached (the ledger of a chat create or an update_deck), even for an oversized summary', () => {
  const big = { checked: 50, fixed: 0, issues: 50, skipped: 0, remaining: { contrast: 50 }, mode: 'lint', findings: Array.from({ length: 50 }, (_, i) => ({ index: i, rule: 'contrast', text: `<i>t</i> https://x.example ${'z'.repeat(200)}` })) }
  const slides = [slide(0), slide(1)]
  const ledger = createReviewLedger()
  ledger.record(slides, big as Loose)
  const got = ledger.summaryFor(slides) as Loose
  assert.equal(got.findings.length, 20)
  for (const f of got.findings) assert.ok(f.text.length <= 80 && !/[<>]|https?:/.test(f.text))
  const [block] = attachReviews([{ type: 'deck-html', slides }], ledger) as Loose[]
  assert.equal(block.review.findings.length, 20)
  // a malformed list never reaches the deck
  const bad = createReviewLedger()
  bad.record(slides, { ...big, findings: 'x' } as Loose)
  assert.deepEqual((bad.summaryFor(slides) as Loose).findings ?? [], [])
})

test('counts only outside the deck: no finding text reaches a telemetry span or a log line', async () => {
  const exporter = new InMemorySpanExporter()
  const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
  trace.disable()
  assert.ok(trace.setGlobalTracerProvider(provider))
  const logged: string[] = []
  const orig: Record<string, unknown> = {}
  for (const k of ['debug', 'info', 'warn', 'error'] as const) {
    orig[k] = (logger as Loose)[k]
    ;(logger as Loose)[k] = (...a: unknown[]) => logged.push(JSON.stringify(a, (_k, v) => (v instanceof Error ? { message: v.message, stack: v.stack } : v)))
  }
  try {
    const s = await reviewDeck(() => [lintFinding('text_overflow', `${SECRET} texto do usuário`)])
    assert.ok(JSON.stringify(s.findings).includes(SECRET), 'the deck metadata does carry it')
    await provider.forceFlush()
    const spans = exporter.getFinishedSpans()
    assert.ok(spans.some((sp) => sp.name === 'deck_review'), 'the telemetry event was emitted')
    assert.ok(!JSON.stringify(spans.map((sp) => ({ n: sp.name, a: sp.attributes, e: sp.events }))).includes(SECRET), 'telemetry is counts only')
    assert.ok(!logged.join('\n').includes(SECRET), 'logs are counts only')
  } finally {
    for (const k of Object.keys(orig)) (logger as Loose)[k] = orig[k]
    trace.disable()
  }
})
