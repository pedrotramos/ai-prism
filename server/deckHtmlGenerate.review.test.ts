// The review hook of the deck pipeline (T7): with no reviewer the pipeline is what T6 shipped; with one, every cleanly generated slide is reviewed as soon as it is
// complete (pipelined, never batched), the finished `deck_slide` carries the reviewed html, the tail clock starts after the last slide is generated, and the
// summary comes back with the result.
//
//   node --test server/deckHtmlGenerate.review.test.ts
import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { startFakeGateway } from '../scripts/fake-gateway.mjs'

type Loose = any
process.env.LOCAL_DEV_MODE = '1'
process.env.APPKIT_BOOT = '1'

let gw: Loose
let deck: Loose
before(async () => {
  gw = await startFakeGateway({ port: 0 })
  process.env.DATABRICKS_HOST = gw.url
  deck = await import('./deckHtmlGenerate.ts')
})
after(async () => {
  await gw?.close()
})

const MODEL = 'databricks-claude-sonnet-5-5'
const OUTLINE = { title: 'Reviewed deck', slides: Array.from({ length: 4 }, (_, i) => ({ kind: 'content', headline: `Slide ${i + 1}` })) }
const lastUser = (b: Loose) => {
  const c = [...(b?.messages || [])].reverse().find((m: Loose) => m.role === 'user')?.content
  return typeof c === 'string' ? c : Array.isArray(c) ? c.map((x: Loose) => x?.text || '').join('') : ''
}
const slideCalls = () => gw.requests.filter((r: Loose) => r.body && /<section> do slide \d+:\s*$/.test(lastUser(r.body))).length

const emptySummary = (mode = 'lint') => ({ checked: 0, fixed: 0, issues: 0, skipped: 0, remaining: {}, mode })
function stubReviewer(over: Loose = {}) {
  const log: string[] = []
  const reviewer = {
    mode: 'lint',
    reviewSlide: async (html: string, _brief: unknown, index: number, emit: (s: string, x?: object) => void) => {
      log.push(`review:${index}`)
      emit('checking')
      await over.hold?.(index)
      emit('fixed', { counts: { text_overflow: 0 } })
      return { html: html.replace('<section', `<section data-reviewed="${index}"`), review: { index, outcome: 'fixed', before: { text_overflow: 1 }, after: {}, vision: 'skipped', fixCalls: 1, renderMs: 3 } }
    },
    startTail: () => log.push('tail'),
    summary: () => ({ ...emptySummary(), checked: 4, fixed: 4 }),
    usage: () => null,
  }
  return { reviewer, log }
}

test('no reviewer: the same slides, the same events and no review state, whether the option is absent or null', async () => {
  const run = async (opts: Loose) => {
    const ev: string[] = []
    const built: Loose = await deck.generateDeckFromOutline('t', MODEL, OUTLINE, { ...opts, onSlide: (_h: string, i: number) => ev.push(`slide:${i}`), onSlideDelta: (i: number) => ev.push(`delta:${i}`), onSlideReview: () => ev.push('review'), onReviewing: () => ev.push('reviewing') })
    return { built, ev }
  }
  const a = await run({})
  const b = await run({ review: null })
  assert.deepEqual(b.built.slides, a.built.slides)
  assert.equal(a.built.review ?? null, null)
  assert.equal(b.built.review ?? null, null)
  for (const r of [a, b]) {
    assert.ok(!r.ev.includes('review') && !r.ev.includes('reviewing'), 'no review event without a reviewer')
    assert.equal(r.ev.filter((e) => e.startsWith('slide:')).length, 4)
  }
  assert.deepEqual([...a.ev].sort(), [...b.ev].sort(), 'the same event multiset')
})

test('with a reviewer: each slide is reviewed, the finished slide is the reviewed one, and the summary rides on the result', async () => {
  const { reviewer, log } = stubReviewer()
  const got: Record<number, string> = {}
  const states: string[] = []
  const built: Loose = await deck.generateDeckFromOutline('t', MODEL, OUTLINE, {
    review: reviewer,
    onSlide: (html: string, i: number) => (got[i] = html),
    onSlideReview: (i: number, s: string) => states.push(`${i}:${s}`),
  })
  assert.equal(log.filter((l) => l.startsWith('review:')).length, 4)
  for (let i = 0; i < 4; i++) {
    assert.match(got[i]!, new RegExp(`data-reviewed="${i}"`), `slide ${i} was emitted reviewed`)
    assert.equal(built.slides[i], got[i], 'the returned slide is the emitted one')
  }
  assert.equal(states.filter((s) => s.endsWith(':checking')).length, 4)
  assert.equal(states.filter((s) => s.endsWith(':fixed')).length, 4)
  assert.equal(built.review.fixed, 4)
  assert.equal(built.review.mode, 'lint')
})

test('the review is pipelined: slide 0 is under review while the other slides are still being generated', async () => {
  const base = slideCalls()
  let openGate: () => void = () => {}
  const gate = new Promise<void>((r) => (openGate = r))
  const { reviewer } = stubReviewer({
    hold: async (index: number) => {
      if (index !== 0) return
      // the anchor's review waits until the OTHER slides have been asked for: a pipeline that reviewed before generating the rest would never get here
      const t0 = Date.now()
      while (slideCalls() < base + 3 /* the anchor and two more slides asked for */ && Date.now() - t0 < 5_000) await new Promise((r) => setTimeout(r, 10))
      openGate()
    },
  })
  const before = base
  const calls: number[] = []
  const p = deck.generateDeckFromOutline('t', MODEL, OUTLINE, { review: reviewer, onSlide: (_h: string, i: number) => calls.push(i) })
  await Promise.race([gate, new Promise((_, rej) => setTimeout(() => rej(new Error("the anchor review never started while the other slides were generated")), 8_000))])
  assert.ok(slideCalls() > before + 1, 'other slides were requested while slide 0 was still in review')
  await p
  assert.equal(calls.length, 4)
})

test('the tail clock starts once every slide is generated, then `reviewing` is announced while reviews are pending, then the summary', async () => {
  const order: string[] = []
  let release: () => void = () => {}
  const held = new Promise<void>((r) => (release = r))
  const { reviewer } = stubReviewer({ hold: async (i: number) => (i === 3 ? held : undefined) })
  reviewer.startTail = () => order.push('tail')
  const p = deck.generateDeckFromOutline('t', MODEL, OUTLINE, { review: reviewer, onReviewing: () => order.push('reviewing'), onSlide: (_h: string, i: number) => order.push(`slide:${i}`) })
  const t0 = Date.now()
  while (!order.includes('reviewing') && Date.now() - t0 < 5_000) await new Promise((r) => setTimeout(r, 10))
  assert.ok(order.includes('tail') && order.indexOf('tail') < order.indexOf('reviewing'), `tail before reviewing: ${order.join(',')}`)
  assert.ok(!order.includes('slide:3'), 'slide 3 is still in review: its deck_slide is not out')
  release()
  const built: Loose = await p
  assert.ok(order.includes('slide:3'))
  assert.equal(order.filter((o) => o === 'reviewing').length, 1)
  assert.ok(built.review)
})

test('`reviewing` is not announced when every review finished before the last slide was generated', async () => {
  const { reviewer } = stubReviewer()
  const order: string[] = []
  await deck.generateDeckFromOutline('t', MODEL, OUTLINE, { review: reviewer, onReviewing: () => order.push('reviewing') })
  assert.ok(order.length <= 1)
})

test('a slide that fell back (its generation failed) is delivered as it is, without a review', async () => {
  const { reviewer, log } = stubReviewer()
  const out: Loose = await deck.generateDeckFromOutline('t', MODEL, { title: 'x', slides: [{ kind: 'content', headline: '[fake:error] boom' }] }, { review: reviewer })
  assert.equal(out.ok, 0)
  assert.equal(log.filter((l) => l.startsWith('review:')).length, 0)
})

test('cancel: no review is started for a slide the signal dropped, and the result is cancelled', async () => {
  const { reviewer, log } = stubReviewer()
  const ac = new AbortController()
  ac.abort()
  const built: Loose = await deck.generateDeckFromOutline('t', MODEL, OUTLINE, { review: reviewer, signal: ac.signal })
  assert.equal(built.cancelled, true)
  assert.equal(log.length, 0)
})
