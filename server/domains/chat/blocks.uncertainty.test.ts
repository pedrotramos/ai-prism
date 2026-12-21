// C3: the `uncertainty` prism-block (design-citations §4 Q3, U-A). Pure tests of sanitizeUncertainty and of its wiring
// into extractPrismBlocks; the real-turn tests live in turnUncertainty.test.ts.
import test from 'node:test'
import assert from 'node:assert/strict'
import { sanitizeUncertainty, extractPrismBlocks, numberUncertaintySources } from './blocks.ts'

type Loose = any
const TODAY = new Date('2026-11-29T12:00:00Z')
const IDS = new Set(['S1', 'S2', 'S3'])
const item = (extra: Loose = {}) => ({ id: 'u1', label: '0,2 p.p. ainda sem explicação', reason: 'Resíduo da decomposição.', confidence: 'medium', ...extra })
const san = (items: Loose[], evidence = '', opts: Loose = { sourceIds: IDS }): Loose => sanitizeUncertainty({ type: 'uncertainty', items }, evidence, TODAY, opts)

test('a valid item passes through with exactly the fields the client reads', () => {
  const out = san([item({ sources: ['S1'], reviewBy: '2026-11-30' })], 'as devoluções fecham em 2026-11-30')
  assert.deepEqual(out, { type: 'uncertainty', items: [{ id: 'u1', label: item().label, reason: item().reason, confidence: 'medium', reviewBy: '2026-11-30', sources: ['S1'] }] })
})

test('shape: not an object, no items, or no valid item → null (the block is dropped)', () => {
  assert.equal(sanitizeUncertainty(null, '', TODAY), null)
  assert.equal(sanitizeUncertainty({ type: 'uncertainty' }, '', TODAY), null)
  assert.equal(sanitizeUncertainty({ type: 'uncertainty', items: 'x' }, '', TODAY), null)
  assert.equal(san([]), null)
  assert.equal(san([item({ label: '' })]), null)
})

test('at most 3 items per block, in order', () => {
  const out = san([1, 2, 3, 4, 5].map((n) => item({ id: `u${n}` })))
  assert.deepEqual(out.items.map((i: Loose) => i.id), ['u1', 'u2', 'u3'])
})

test('the 3-item cap is per answer when a shared counter is passed', () => {
  const used = new Set<string>()
  const a = san([item({ id: 'u1' }), item({ id: 'u2' })], '', { sourceIds: IDS, used })
  const b = san([item({ id: 'u3' }), item({ id: 'u4' })], '', { sourceIds: IDS, used })
  assert.equal(a.items.length, 2)
  assert.deepEqual(b.items.map((i: Loose) => i.id), ['u3'])
  assert.equal(san([item({ id: 'u5' })], '', { sourceIds: IDS, used }), null)
})

test('id must match ^u\\d{1,2}$ and be unique', () => {
  const out = san([item({ id: 'u1' }), item({ id: 'u1' }), item({ id: 'x1' }), item({ id: 'u123' }), item({ id: 'U2' }), item({ id: 'u12' }), item({ id: 7 })])
  assert.deepEqual(out.items.map((i: Loose) => i.id), ['u1', 'u12'])
})

test('label ≤ 80 and reason ≤ 300, both required and non-empty (an over-long field drops the item, nothing is cut)', () => {
  assert.equal(san([item({ label: 'x'.repeat(80) })]).items.length, 1)
  assert.equal(san([item({ label: 'x'.repeat(81) })]), null)
  assert.equal(san([item({ reason: 'y'.repeat(300) })]).items.length, 1)
  assert.equal(san([item({ reason: 'y'.repeat(301) })]), null)
  assert.equal(san([item({ label: '   ' })]), null)
  assert.equal(san([item({ reason: '' })]), null)
  assert.equal(san([item({ label: undefined })]), null)
  assert.equal(san([item({ reason: 4 })]), null)
  assert.equal(san([item({ label: '  ok  ' })]).items[0].label, 'ok', 'trimmed')
})

test('confidence ∈ {low, medium}; high and anything else is dropped', () => {
  const out = san([item({ id: 'u1', confidence: 'low' }), item({ id: 'u2', confidence: 'high' }), item({ id: 'u3', confidence: 'MEDIUM' }), item({ id: 'u4', confidence: 0.9 }), item({ id: 'u5', confidence: undefined })])
  assert.deepEqual(out.items.map((i: Loose) => [i.id, i.confidence]), [['u1', 'low']])
})

test('sources ⊆ registry ids: unknown ids are dropped, the item stays; no registry → no sources', () => {
  assert.deepEqual(san([item({ sources: ['S1', 'S9', 'S1', 3, 'S2'] })]).items[0].sources, ['S1', 'S2'])
  assert.equal('sources' in san([item({ sources: ['S9'] })]).items[0], false)
  assert.equal('sources' in san([item({ sources: ['S1'] })], '', {}).items[0], false)
  assert.equal('sources' in san([item({ sources: 'S1' })]).items[0], false)
})

test('reviewBy: kept only inside [today, today+400d] AND present in the evidence; otherwise dropped and the item kept', () => {
  const ev = 'fecha em 2026-11-30, 2026-11-28, 2028-01-05 e 2027-12-31'
  const by = (d: unknown, e = ev) => san([item({ reviewBy: d })], e).items[0].reviewBy
  assert.equal(by('2026-11-30'), '2026-11-30')
  assert.equal(by('2026-11-29', 'em 2026-11-29'), '2026-11-29', 'today itself is allowed')
  assert.equal(by('2026-11-28'), undefined, 'the past')
  assert.equal(by('2027-12-31'), '2027-12-31', 'today + 397d')
  assert.equal(by('2027-12-29', '2027-12-29'), '2027-12-29', 'today + 395d')
  assert.equal(by('2028-01-05'), undefined, 'beyond today + 400d')
  assert.equal(by('2026-12-15'), undefined, 'valid window but not in the evidence')
  assert.equal(by('2026-02-30', '2026-02-30'), undefined, 'not a real date')
  assert.equal(by('30/11/2026', '30/11/2026'), undefined, 'must be ISO')
  assert.equal(by(20261130, '2026-11-30'), undefined)
  assert.equal(san([item({ reviewBy: '2026-11-30' })]).items.length, 1, 'item kept without evidence')
})

test('evidence dates: ISO, dd/mm, dd/mm/yyyy, dd/mm/yy, dd-mm-yyyy, dd.mm.yyyy', () => {
  const by = (ev: string, d = '2026-11-30') => san([item({ reviewBy: d })], ev).items[0].reviewBy
  assert.equal(by('prazo 30/11'), '2026-11-30')
  assert.equal(by('prazo 30/11/2026'), '2026-11-30')
  assert.equal(by('prazo 30/11/26'), '2026-11-30')
  assert.equal(by('prazo 30-11-2026'), '2026-11-30')
  assert.equal(by('prazo 30.11.2026'), '2026-11-30')
  assert.equal(by('prazo 3/12', '2026-12-03'), '2026-12-03', 'unpadded')
  assert.equal(by('prazo 30/11/2025'), undefined, 'another year')
  assert.equal(by('prazo 11/30'), undefined, 'mm/dd is not read as dd/mm')
  assert.equal(by('prazo 130/11'), undefined, 'no partial numbers')
  assert.equal(by('prazo 30/110'), undefined)
  assert.equal(by('versão 2.30.11'), undefined, 'a dotted version number is not a date')
})

test('evidence dates: day + month name in en, pt and es', () => {
  const by = (ev: string, d = '2026-11-30') => san([item({ reviewBy: d })], ev).items[0].reviewBy
  for (const ev of [
    'closes on November 30', 'closes on 30 November', 'closes on 30th of November', 'closes Nov 30', 'closes 30 Nov 2026', 'closes November 30, 2026',
    'fecham em 30 de novembro', 'fecham no dia 30 nov', 'fecham em 30 de novembro de 2026', 'fecha en 30 de noviembre', 'cierra el 30 nov.', 'cierra noviembre 30',
  ]) assert.equal(by(ev), '2026-11-30', ev)
  assert.equal(by('fecham em 30 de novembro de 2025'), undefined, 'another year')
  assert.equal(by('fecham em 29 de novembro'), undefined, 'another day')
  assert.equal(by('fecham em 30 de dezembro'), undefined, 'another month')
  assert.equal(by('closes 5 March', '2027-03-05'), '2027-03-05')
  assert.equal(by('cierra el 5 de marzo', '2027-03-05'), '2027-03-05')
  assert.equal(by('fecha em 5 de março', '2027-03-05'), '2027-03-05', 'accent')
  assert.equal(by('fecha em 5 de marco', '2027-03-05'), '2027-03-05', 'no accent')
  assert.equal(by('cierra el 15 sept', '2027-09-15'), '2027-09-15')
  assert.equal(by('fecham em 12 dez', '2026-12-12'), '2026-12-12')
  assert.equal(by('cierra el 12 de diciembre', '2026-12-12'), '2026-12-12')
  assert.equal(by('fecham em 12 mar', '2026-12-12'), undefined)
})

test('a day and a month in unrelated places of the evidence do not make a date', () => {
  const by = (ev: string) => san([item({ reviewBy: '2026-11-30' })], ev).items[0].reviewBy
  assert.equal(by('30 itens vendidos em novembro'), undefined)
  assert.equal(by('novembro: 12 lojas, 30 pedidos'), undefined)
})

test('extractPrismBlocks resolves an uncertainty fence with the evidence context and drops it when no item is valid', () => {
  const fence = (items: Loose[]) => '```prism-block\n' + JSON.stringify({ type: 'uncertainty', items }) + '\n```'
  const ctx = { sourceIds: IDS, evidenceText: 'fecham em 30/11', today: TODAY }
  const ok = extractPrismBlocks(`Valor [[?u1|0,2]].\n\n${fence([item({ reviewBy: '2026-11-30', sources: ['S1', 'S7'] })])}`, [], undefined, [], ctx)
  assert.equal(ok.blocks.length, 1)
  assert.deepEqual(ok.blocks[0].items[0].sources, ['S1'])
  assert.equal(ok.blocks[0].items[0].reviewBy, '2026-11-30')
  assert.match(ok.content, /\{\{block:0\}\}/)
  const none = extractPrismBlocks(fence([item({ confidence: 'high' })]), [], undefined, [], ctx)
  assert.equal(none.blocks.length, 0)
  const noCtx = extractPrismBlocks(fence([item({ reviewBy: '2026-11-30', sources: ['S1'] })]))
  assert.equal(noCtx.blocks.length, 1)
  assert.equal(noCtx.blocks[0].items[0].reviewBy, undefined, 'no evidence → no date')
  assert.equal(noCtx.blocks[0].items[0].sources, undefined, 'no registry → no sources')
})

test('the 3-item cap holds across several uncertainty blocks of one answer', () => {
  const f = (ids: string[]) => '```prism-block\n' + JSON.stringify({ type: 'uncertainty', items: ids.map((id) => item({ id })) }) + '\n```\n'
  const out = extractPrismBlocks(f(['u1', 'u2']) + f(['u3', 'u4']) + f(['u5']), [], undefined, [], { sourceIds: IDS, evidenceText: '', today: TODAY })
  assert.deepEqual(out.blocks.flatMap((b: Loose) => b.items.map((i: Loose) => i.id)), ['u1', 'u2', 'u3'])
})

test('numberUncertaintySources rewrites registry ids to display numbers and drops uncited ones', () => {
  const blocks: Loose[] = [{ type: 'chart' }, { type: 'uncertainty', items: [{ id: 'u1', sources: ['S2', 'S1', 'S3'] }, { id: 'u2' }] }]
  numberUncertaintySources(blocks, [{ id: 'S1', n: 2 }, { id: 'S2', n: 1 }, { id: 'S3', n: null }] as Loose)
  assert.deepEqual(blocks[1].items[0].sources, [1, 2])
  assert.equal('sources' in blocks[1].items[1], false)
  const empty: Loose[] = [{ type: 'uncertainty', items: [{ id: 'u1', sources: ['S9'] }] }]
  numberUncertaintySources(empty, [] as Loose)
  assert.equal('sources' in empty[0].items[0], false)
})
