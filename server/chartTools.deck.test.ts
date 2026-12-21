// update_chart on a DECK figure (design-charts §R.5, CH5): `d:<deckId>:<slide>:<n>` rewrites only that figure's attribute and stages the deck as vN+1 through
// the update_deck machinery (the lease, `of`). The data is byte-identical; a busy deck is a 409 before any work; another chat's, a malformed or a gone deck is
// the same not-found as every other chart id.
//   node --test server/chartTools.deck.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { isDeckChartId, knownCharts, applyDeckChartEdit, UPDATE_CHART_NOT_FOUND } from './chartTools.ts'
import { artifactToolDefs, invokeArtifactTool } from './domains/artifacts/artifactTools.ts'
import { createArtifactStage, applyStagedArtifacts } from './domains/artifacts/artifactPersist.ts'
import { extractPrismBlocks, sanitizeHtmlDeck } from './domains/chat/blocks.ts'
import { findChartFigures } from '../shared/deckChartPlaceholders.ts'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any
const SPEC = { v: 2, type: 'bar', data: { series: [{ name: 'Receita', data: [{ label: 'Norte', value: 10 }, { label: 'Sul', value: 30 }] }] }, format: { title: 'Sul lidera', labels: { show: 'all' } } }
const figure = (spec: unknown) => `<figure class="prism-chart" data-size="half" data-prism-chart='${JSON.stringify(spec)}'></figure>`
const SLIDES = ['<section class="slide"><h2>Capa</h2></section>', `<section class="slide"><h2>Dados</h2>${figure(SPEC)}${figure({ ...SPEC, type: 'line' })}</section>`]
const DECK = { id: '9', sessionId: '1', title: 'Deck', slides: SLIDES, format: 'html' }
const attrOf = (html: string, n: number): Loose => JSON.parse(findChartFigures(html)[n]!.spec as string)

const lease = { email: 'a@test.invalid', token: 'tok', kind: 'deck', id: '9', claim: 'c', revision: 1 }
function leases(result: Loose, record: string[] = []) {
  return { get: () => null, releaseAll: async () => {}, announce: () => {}, refuse: (r: Loose) => record.push(r.reason), release: async () => {}, isRefused: () => false, classify: async (kind: string, id: string) => ({ kind, id, reason: 'gone' }), acquire: async () => result }
}
const deps = (over: Record<string, unknown> = {}) => ({ getDeck: async () => DECK, getSpreadsheet: async () => null, getDocument: async () => null, getSelectedDeckTemplate: async () => null, generateDeckFromOutline: async () => { throw new Error('no generation') }, readChart: async () => null, ...over }) as Loose
const ctxFor = (extra: Record<string, unknown> = {}) => ({ email: 'a@test.invalid', sessionId: '1', toolCallId: 'c1', send: () => {}, artifacts: createArtifactStage(), leases: leases({ lease }), ...extra }) as Loose
const KNOWN = { deck: [{ id: '9', title: 'Deck' }], chart: [{ id: 'd:9:1:0', title: 'Sul lidera', type: 'bar' }] }
const resolver = () => artifactToolDefs({ known: KNOWN }).find((d) => d.def.function.name === 'update_chart')!.resolver
const staged = (ctx: Loose) => extractPrismBlocks(applyStagedArtifacts(`{{toolcall:${ctx.toolCallId}}}`, ctx.artifacts)).blocks as Loose[]

test('isDeckChartId: only the d:<deck>:<slide>:<n> shape', () => {
  for (const ok of ['d:9:1:0', 'd:123:0:12']) assert.equal(isDeckChartId(ok), true, ok)
  for (const bad of ['d:9:1', 'd:x:1:0', 'd:9:-1:0', 'c:9:1', 'd:9:1:0:0', 'd:99999999999999999999:1:0', '', null, 7]) assert.equal(isDeckChartId(bad), false, String(bad))
})

test('applyDeckChartEdit rewrites only that figure\'s attribute: the other slides, the other figure and the data are untouched', () => {
  const r = applyDeckChartEdit(SLIDES, 'd:9:1:0', { format: { title: 'Novo', labels: null }, type: 'line' }) as Loose
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.equal(r.slides[0], SLIDES[0])
  const first = attrOf(r.slides[1], 0)
  assert.equal(first.type, 'line')
  assert.equal(first.format.title, 'Novo')
  assert.ok(!('labels' in first.format))
  assert.deepEqual(first.data, SPEC.data, 'the data is the stored data')
  assert.deepEqual(attrOf(r.slides[1], 1), { ...SPEC, type: 'line' }, 'the second figure is untouched')
  assert.match(r.slides[1], /<h2>Dados<\/h2>/)
})

test('a data key is unknown_key; a figure that does not exist is the not-found', () => {
  const r = applyDeckChartEdit(SLIDES, 'd:9:1:0', { data: { series: [] } }) as Loose
  assert.equal(r.ok, false)
  assert.equal(r.issues[0].code, 'unknown_key')
  for (const id of ['d:9:1:5', 'd:9:7:0', 'd:9:0:0']) assert.equal((applyDeckChartEdit(SLIDES, id, { format: { title: 'x' } }) as Loose).notFound, true, id)
})

test('a type that does not fit returns compatible_types', () => {
  const r = applyDeckChartEdit(SLIDES, 'd:9:1:0', { type: 'sankey' }) as Loose
  assert.equal(r.ok, false)
  assert.ok(Array.isArray(r.compatible_types) && r.compatible_types.includes('bar'))
})

test('knownCharts lists the deck figures (d: ids) after the chat charts, bounded to 8', () => {
  const hist = [{ blocks: [{ type: 'deck-html', deckId: '9', title: 'Deck', slides: SLIDES }] }]
  const k = knownCharts(hist)
  assert.deepEqual(k.map((c) => c.id), ['d:9:1:0', 'd:9:1:1'])
  assert.equal(k[0]!.type, 'bar')
  assert.equal(k[0]!.title, 'Sul lidera')
  const many = [{ blocks: [{ type: 'deck-html', deckId: '4', slides: [`<section>${Array.from({ length: 12 }, () => figure(SPEC)).join('')}</section>`] }] }]
  assert.equal(knownCharts(many).length, 8)
})

test('update_chart on a deck figure stages the deck as the next version of the same deck (of), only that attribute changed', async () => {
  const ctx = ctxFor()
  const out = await invokeArtifactTool('tok', resolver(), { chart_id: 'd:9:1:0', format: { title: 'Outro título' } }, ctx, deps())
  assert.match(out.resultText, /staged as the next version/)
  const [b] = staged(ctx)
  assert.equal(b.type, 'deck-html')
  assert.deepEqual(b.of, { kind: 'deck', id: '9' })
  assert.equal(attrOf(b.slides[1], 0).format.title, 'Outro título')
  assert.deepEqual(attrOf(b.slides[1], 0).data, SPEC.data)
  assert.equal(b.slides[0], SLIDES[0])
})

test('two restyles of different figures of one deck in one answer both land (the second reads the first)', async () => {
  const ctx = ctxFor()
  await invokeArtifactTool('tok', resolver(), { chart_id: 'd:9:1:0', format: { title: 'A' } }, ctx, deps())
  ctx.toolCallId = 'c2'
  await invokeArtifactTool('tok', resolver(), { chart_id: 'd:9:1:1', format: { title: 'B' } }, ctx, deps())
  assert.equal(ctx.artifacts.size, 1, 'one deck, one staged version')
  const [b] = extractPrismBlocks(applyStagedArtifacts('{{toolcall:c1}}{{toolcall:c2}}', ctx.artifacts)).blocks as Loose[]
  assert.equal(attrOf(b.slides[1], 0).format.title, 'A')
  assert.equal(attrOf(b.slides[1], 1).format.title, 'B')
})

test('a deck that is being generated or reviewed is a 409 busy tool error, before the source is read', async () => {
  for (const phase of ['generating', 'reviewing']) {
    let read = 0
    const ctx = ctxFor({ leases: leases({ busy: true, phase, retryAfterMs: 4000 }) })
    await assert.rejects(
      invokeArtifactTool('tok', resolver(), { chart_id: 'd:9:1:0', format: { title: 'x' } }, ctx, deps({ getDeck: async () => (read++, DECK) })),
      (e: Loose) => e.status === 409 && new RegExp(phase).test(e.message)
    )
    assert.equal(read, 0, 'nothing is read while it is busy')
    assert.equal(ctx.artifacts.size, 0)
  }
})

test('isolation: another chat\'s deck, a deck that is gone, a lease the caller cannot take and a malformed id are all the same not-found', async () => {
  const cases: Array<[string, Loose, Loose]> = [
    ['other chat', { id: '9', sessionId: '2', title: 'D', slides: SLIDES }, { lease }],
    ['gone', null, { lease }],
    ['not mine', DECK, null],
    ['malformed', DECK, { lease }],
  ]
  for (const [name, deck, got] of cases) {
    const ctx = ctxFor({ leases: leases(got) })
    await assert.rejects(
      invokeArtifactTool('tok', resolver(), { chart_id: name === 'malformed' ? 'd:9:1' : 'd:9:1:0', format: { title: 'x' } }, ctx, deps({ getDeck: async () => deck })),
      (e: Loose) => e.message === UPDATE_CHART_NOT_FOUND && e.status === 404,
      name
    )
    assert.equal(ctx.artifacts.size, 0, name)
  }
})

test('the staged deck goes through the same sanitizer as every deck write', async () => {
  const ctx = ctxFor()
  await invokeArtifactTool('tok', resolver(), { chart_id: 'd:9:1:0', format: { title: 'ok' } }, ctx, deps())
  const [b] = staged(ctx)
  assert.deepEqual(sanitizeHtmlDeck({ title: b.title, slides: b.slides })!.slides, b.slides, 'already canonical')
})

test('update_deck then update_chart in one answer: both edits land (the chart edit builds on the staged deck)', async () => {
  const ctx = ctxFor()
  const generate = async () => ({ slides: ['<section class="slide"><h2>Nova capa</h2></section>'] })
  await invokeArtifactTool('tok', artifactToolDefs({ deck: true, known: KNOWN }).find((d) => d.def.function.name === 'update_deck')!.resolver, { deck_id: '9', title: 'Novo título', slides: [{ index: 0, headline: 'Nova capa' }] }, ctx, deps({ generateDeckFromOutline: generate }))
  ctx.toolCallId = 'c2'
  await invokeArtifactTool('tok', resolver(), { chart_id: 'd:9:1:0', format: { title: 'Depois' } }, ctx, deps())
  assert.equal(ctx.artifacts.size, 1)
  const [b] = extractPrismBlocks(applyStagedArtifacts('{{toolcall:c1}}{{toolcall:c2}}', ctx.artifacts)).blocks as Loose[]
  assert.match(b.slides[0], /Nova capa/)
  assert.equal(attrOf(b.slides[1], 0).format.title, 'Depois')
  assert.equal(b.title, 'Novo título', 'the staged title is kept too')
})
