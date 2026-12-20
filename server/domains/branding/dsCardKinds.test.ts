// Import-time card kinds (design-slides §4.6): a DS whose cards carry no kind gets them from one cheap labeling call, written into the card JSON.
//   node --test server/domains/branding/dsCardKinds.test.ts
import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { startFakeGateway } from '../../../scripts/fake-gateway.mjs'

type Loose = any
process.env.LOCAL_DEV_MODE = '1'
process.env.APPKIT_BOOT = '1'

let gw: Loose
let llm: Loose
let kinds: Loose
before(async () => {
  gw = await startFakeGateway({ port: 0 })
  process.env.DATABRICKS_HOST = gw.url
  llm = await import('../../llm.ts')
  kinds = await import('./dsCardKinds.ts')
})
after(async () => {
  await gw?.close()
})

const CARDS = [
  { id: 'k1', group: 'Slides', title: 'Slide 01', html: '<section><h1>Relatório anual</h1><p>Capa do documento</p></section>' },
  { id: 'k2', group: 'Slides', title: 'Slide 02', html: '<section><h2>Obrigado</h2><p>Encerramento e contato</p></section>' },
  { id: 'k3', group: 'Colors', title: 'Paleta', html: '<div>cores</div>' },
]

test('labelDsCardKinds returns a valid kind per card id and drops anything outside the vocabulary', async () => {
  const out = await llm.labelDsCardKinds('tok', CARDS.slice(0, 2).map((c) => ({ id: c.id, title: c.title, group: c.group, text: c.html.replace(/<[^>]*>/g, ' ') })))
  assert.deepEqual(out, { k1: 'cover', k2: 'closing' })
})

test('labelDsCardKinds ignores a model answer with unknown kinds or ids', async () => {
  const real = globalThis.fetch
  globalThis.fetch = async () => new Response(JSON.stringify({ choices: [{ message: { content: '{"kinds":{"k1":"banana","zzz":"cover","k2":"Closing"}}' }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 5 } }), { status: 200 })
  try {
    const out = await llm.labelDsCardKinds('tok', [{ id: 'k1', title: 'a' }, { id: 'k2', title: 'b' }])
    assert.deepEqual(out, { k2: 'closing' })
  } finally {
    globalThis.fetch = real
  }
})

test('labelMissingCardKinds: unlabeled slide cards get a kind at import; labeled ones and other groups are left alone', async () => {
  gw.requests.length = 0
  const cards = [...CARDS, { id: 'k4', group: 'Slides', title: 'Slide 04', kind: 'kpi', html: '<section></section>' }]
  const out = await kinds.labelMissingCardKinds('tok', cards)
  assert.equal(out.find((c: Loose) => c.id === 'k1').kind, 'cover')
  assert.equal(out.find((c: Loose) => c.id === 'k2').kind, 'closing')
  assert.equal(out.find((c: Loose) => c.id === 'k3').kind, undefined)
  assert.equal(out.find((c: Loose) => c.id === 'k4').kind, 'kpi')
  assert.equal(gw.requests.filter((r: Loose) => r.path.endsWith('/chat/completions')).length, 1, 'one call for the whole DS')
  assert.equal((cards[0] as Loose).kind, undefined, 'the input is not mutated')
})

test('labelMissingCardKinds: no call when every slide card is labeled; a client-sent kind outside the vocabulary is dropped; a gateway failure leaves the cards as they are', async () => {
  gw.requests.length = 0
  const done = [{ id: 'a', group: 'Slides', title: 'x', kind: 'cover', html: '<section></section>' }]
  assert.deepEqual(await kinds.labelMissingCardKinds('tok', done), done)
  assert.equal(gw.requests.length, 0)
  const real = globalThis.fetch
  globalThis.fetch = async () => new Response('boom', { status: 500 })
  try {
    const out = await kinds.labelMissingCardKinds('tok', [{ id: 'b', group: 'Slides', title: 'x', kind: 'evil<script>', html: '<section></section>' }])
    assert.equal(out[0].kind, undefined)
    assert.equal(out[0].title, 'x')
  } finally {
    globalThis.fetch = real
  }
})
