// Generation uses the per-kind specimens and the anchor order (design-slides §4.5, §4.6). Fake gateway, no live model.
//   node --test server/deckHtmlGenerate.specimens.test.ts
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
const textOf = (c: Loose) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((x: Loose) => x?.text || '').join('') : '')
const lastUser = (b: Loose) => textOf([...(b?.messages || [])].reverse().find((m: Loose) => m.role === 'user')?.content)
const systemOf = (b: Loose) => (b?.messages || []).filter((m: Loose) => m.role === 'system').map((m: Loose) => textOf(m.content)).join('\n')
const slideCalls = () => gw.requests.filter((r: Loose) => r.body && /<section> do slide \d+:\s*$/.test(lastUser(r.body)))
const slideNo = (r: Loose) => Number(/<section> do slide (\d+):/.exec(lastUser(r.body))![1])

const BODY_COVER = '<html><head><style>body{background:var(--ink);color:#fff;padding:88px;width:1280px;height:720px}</style></head><body><!-- MARK-COVER --><h1>Capa</h1></body></html>'
const TEMPLATE = {
  primaryColor: '#112233',
  palette: [{ varName: '--ink', value: '#101018' }],
  dsCards: [
    { id: 'a', group: 'Slides', title: 'Content', html: '<section class="slide"><!-- MARK-CONTENT --></section>' },
    { id: 'b', group: 'Templates', title: 'Capa', html: BODY_COVER },
    { id: 'c', group: 'Slides', title: 'Closing', html: '<section class="slide"><!-- MARK-CLOSING --></section>' },
  ],
}
const OUTLINE = { title: 'D', slides: [{ kind: 'cover', headline: 'Oi' }, { kind: 'divider', headline: 'Parte 1' }, { kind: 'content', headline: 'A' }, { kind: 'content', headline: 'B' }, { kind: 'closing', headline: 'Fim' }] }

test('the first content slide is generated first (the style anchor), then the rest are anchored on it', async () => {
  gw.requests.length = 0
  const built: Loose = await deck.generateDeckFromOutline('t', MODEL, OUTLINE, { template: TEMPLATE })
  assert.equal(built.slides.length, 5)
  const calls = slideCalls()
  assert.equal(slideNo(calls[0]), 3, 'slide 3 (index 2) is the first content slide')
  assert.ok(!/SLIDE JÁ MATERIALIZADO/.test(systemOf(calls[0].body)), 'the anchor has no anchor')
  for (const c of calls.slice(1)) assert.match(systemOf(c.body), /SLIDE JÁ MATERIALIZADO[\s\S]*Fake slide 3/)
  assert.deepEqual(calls.map(slideNo).sort(), [1, 2, 3, 4, 5])
  // the cover goes right after the anchor
  assert.equal(slideNo(calls[1]), 1)
})

test('each slide sees the specimens of its own kind', async () => {
  gw.requests.length = 0
  await deck.generateDeckFromOutline('t', MODEL, OUTLINE, { template: TEMPLATE })
  const by = (n: number) => systemOf(slideCalls().find((c: Loose) => slideNo(c) === n).body)
  assert.match(by(1), /MARK-COVER/)
  assert.match(by(5), /MARK-CLOSING/)
  assert.match(by(3), /MARK-CONTENT/)
  assert.doesNotMatch(by(3), /MARK-COVER/)
  assert.doesNotMatch(by(1), /MARK-CLOSING/)
})

test('the cover keeps its own template surface (body variant) as slide-local style', async () => {
  const built: Loose = await deck.generateDeckFromOutline('t', MODEL, OUTLINE, { template: TEMPLATE })
  assert.match(built.slides[0], /^<section class="slide" style="[^"]*background:\s*var\(--ink\)/)
  assert.doesNotMatch(built.slides[2], /var\(--ink\)/, 'a content slide does not inherit the cover surface')
})

test('a deck without kinds keeps slide 0 as the anchor', async () => {
  gw.requests.length = 0
  await deck.generateDeckFromOutline('t', MODEL, { title: 'K', slides: [{ headline: 'A' }, { headline: 'B' }] }, { template: TEMPLATE })
  assert.equal(slideNo(slideCalls()[0]), 1)
})

test('a surface var() of a name the design system does not define never reaches the slide', async () => {
  const tpl = { ...TEMPLATE, dsCards: [{ id: 'z', group: 'Templates', title: 'Capa', html: '<html><head><style>body{background:var(--remote-background);color:#fff}</style></head><body><h1>Capa</h1></body></html>' }] }
  const built: Loose = await deck.generateDeckFromOutline('t', MODEL, { title: 'D', slides: [{ kind: 'cover', headline: 'Oi' }] }, { template: tpl })
  assert.doesNotMatch(built.slides[0], /remote-background/)
})

test('S4: a made-up asset id is canonicalized before the slide is recorded: the stored slide has the real id, an unmatched <img> is gone', async () => {
  const withAssets = { ...TEMPLATE, iconAssets: [{ id: 'illustration_ds_4', kind: 'illustration', label: 'Illustration Network', dataUrl: 'data:image/png;base64,AAAA' }] }
  const outline = { title: 'D', slides: [{ kind: 'content', headline: 'A [fake:made-up-asset]' }] }
  const seen: string[] = []
  const built: Loose = await deck.generateDeckFromOutline('t', MODEL, outline, { template: withAssets, onSlide: (h: string) => seen.push(h) })
  assert.match(built.slides[0], /data-ds-asset-id="illustration_ds_4"/)
  assert.doesNotMatch(built.slides[0], /Illustration Network|rocket-launch/)
  assert.equal((built.slides[0].match(/<img\b/g) || []).length, 1)
  assert.deepEqual(seen, built.slides, 'the slide shown live is the canonicalized one')
})
