// Live build, generator side: each slide call streams, its partial HTML goes out as
// onSlideDelta(index, chunk) BEFORE the finished onSlide, a cancel stops it.
//
//   node --test server/deckHtmlGenerate.stream.test.ts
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
const OUTLINE = { title: 'Live deck', slides: Array.from({ length: 4 }, (_, i) => ({ kind: 'content', headline: `Slide ${i + 1}` })) }
const lastUser = (b: Loose) => {
  const c = [...(b?.messages || [])].reverse().find((m: Loose) => m.role === 'user')?.content
  // a prompt-cached message arrives as text blocks
  return typeof c === 'string' ? c : Array.isArray(c) ? c.map((x: Loose) => x?.text || '').join('') : ''
}
const isSlideCall = (r: Loose) => r.body && /<section> do slide \d+:\s*$/.test(lastUser(r.body))

test('every slide call streams, and its deltas arrive before its finished slide', async () => {
  const log: string[] = []
  const chunks: Record<number, string> = {}
  const built: Loose = await deck.generateDeckFromOutline('t', MODEL, OUTLINE, {
    onSlideDelta: (i: number, chunk: string) => {
      log.push(`delta:${i}`)
      chunks[i] = (chunks[i] || '') + chunk
    },
    onSlide: (_html: string, i: number) => log.push(`slide:${i}`),
  })
  assert.equal(built.slides.length, 4)
  assert.equal(gw.requests.filter(isSlideCall).length, 4)
  assert.ok(gw.requests.filter(isSlideCall).every((r: Loose) => r.body.stream === true), 'the slide calls are streaming requests')
  for (let i = 0; i < 4; i++) {
    const firstDelta = log.indexOf(`delta:${i}`)
    assert.ok(firstDelta >= 0, `slide ${i} has deltas`)
    assert.ok(firstDelta < log.indexOf(`slide:${i}`), `slide ${i}: delta before the finished slide`)
    assert.ok((built.slides[i] as string).startsWith((chunks[i] as string).replace(/<\/section>$/, '')), `slide ${i}: the deltas are a prefix of the final slide`)
  }
})

test('the ledger kind of a slide call survives streaming (usageKind)', async () => {
  const built: Loose = await deck.generateDeckFromOutline('t', MODEL, { title: 'K', slides: [{ kind: 'content', headline: 'A' }] }, { usageKind: 'artifact' })
  assert.equal(built.slides.length, 1)
  assert.ok(built.usage && built.usage.prompt_tokens > 0, 'usage of the streamed call is returned')
})

test('a cancel mid-slide emits no further delta and no slide', async () => {
  const hold: Loose = gw.hold(isSlideCall, { head: 4 })
  try {
    const ac = new AbortController()
    const deltas: number[] = []
    const slides: number[] = []
    const run = deck.generateDeckFromOutline('t', MODEL, OUTLINE, { signal: ac.signal, onSlideDelta: (i: number) => deltas.push(i), onSlide: (_h: string, i: number) => slides.push(i) })
    await hold.entered
    ac.abort()
    const built: Loose = await run
    const seen = deltas.length
    hold.release()
    await new Promise((r) => setTimeout(r, 50))
    assert.equal(built.cancelled, true)
    assert.deepEqual(slides, [])
    assert.equal(deltas.length, seen, 'nothing after the abort')
  } finally {
    hold.release()
  }
})
