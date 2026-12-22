// Citation marks in the chat (design-citations §4 Q1/Q3/Q4): the pure rules behind the chips, the
// uncertainty marks and the live hold-back. Expected values are written by hand from the design.
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { splitMarks, holdBackPartialMark, liveNumbers, resolveCite, uncItemsFromBlocks, visibleText, safeHttpUrl, type ClientSource, type CitationCtx } from './citationMarks.ts'
const src = (id: string, n: number | null, extra: Partial<ClientSource> = {}): ClientSource => ({
  id,
  n,
  kind: 'uc-table',
  title: `tabela_${id}`,
  toolCallId: 'tc1',
  ...extra,
})

const ctxOf = (sources: ClientSource[], blocks: unknown[] = []): CitationCtx => ({
  sources,
  numbers: liveNumbers('', sources),
  unc: uncItemsFromBlocks(blocks),
})

const UNC_BLOCK = {
  type: 'uncertainty',
  items: [{ id: 'u1', label: '0,2 p.p. sem explicação', reason: 'Resíduo da decomposição.', confidence: 'medium', reviewBy: '2026-11-30', sources: [1] }],
}

test('splitMarks reads live and canonical forms, in order, outside code', () => {
  const parts = splitMarks('a[[S1]] b[[S1, S3]] c[[?u1|0,2 p.p.]] d{{cite:1,3}} e{{unc:u1|0,2 p.p.}}')
  const kinds = parts.map((p) => (typeof p === 'string' ? 'text' : p.kind))
  assert.deepEqual(kinds, ['text', 'cite', 'text', 'cite', 'text', 'unc', 'text', 'cite', 'text', 'unc'])
  assert.deepEqual((parts[1] as { ids: string[] }).ids, ['S1'])
  assert.deepEqual((parts[3] as { ids: string[] }).ids, ['S1', 'S3'])
  assert.equal((parts[5] as { value: string }).value, '0,2 p.p.')
  assert.deepEqual((parts[7] as { ids: string[] }).ids, ['1', '3'])
})

test('splitMarks leaves markers inside fenced code and code spans alone', () => {
  const t = 'x `[[S1]]` y\n\n```\n[[S1]] {{cite:1}}\n```\n'
  assert.deepEqual(splitMarks(t), [t])
})

test('resolveCite: live ids match the registry, canonical numbers match n, unknown ids are dropped', () => {
  const ctx = ctxOf([src('S1', 1), src('S2', null)])
  assert.deepEqual(resolveCite(['S1', 'S2', 'S9'], ctx).map((s) => s.id), ['S1', 'S2'])
  assert.deepEqual(resolveCite(['1', '7'], ctx).map((s) => s.id), ['S1'])
  assert.deepEqual(resolveCite(['S1', 's1', '1'], ctx).map((s) => s.id), ['S1'], 'deduped')
  assert.deepEqual(resolveCite(['S9'], ctx), [])
})

test('liveNumbers numbers known sources by first citation, not by registry order', () => {
  const m = liveNumbers('x[[S2]] y[[S1,S2]] z[[S9]]', [src('S1', null), src('S2', null)])
  assert.equal(m.get('S2'), 1)
  assert.equal(m.get('S1'), 2)
  assert.equal(m.has('S9'), false)
})

test('holdBackPartialMark hides an unclosed tail marker and nothing else', () => {
  for (const tail of ['[', '[[', '[[S', '[[S1', '[[S1]', '[[S1,S', '[[?u1|0,2 p', '[[?u1|0,2 p.p.]', '{{cite:1,', '{{unc:u1|0,2', '{{ci']) {
    assert.equal(holdBackPartialMark(`Texto ${tail}`), 'Texto ', `hides ${JSON.stringify(tail)}`)
  }
  for (const done of ['Texto [[S1]]', 'Texto [[?u1|0,2 p.p.]]', 'Texto {{cite:1}}', 'Texto [link](x)', 'Texto [a] [b', 'Texto {x}']) {
    assert.equal(holdBackPartialMark(done), done, `keeps ${JSON.stringify(done)}`)
  }
})

test('holdBackPartialMark leaves a tail inside an open code fence, and a tail too long to be a marker', () => {
  const fenced = 'Ex:\n\n```js\nconst a = [[1, 2], [3'
  assert.equal(holdBackPartialMark(fenced), fenced)
  const long = `Texto [[${'x'.repeat(80)}`
  assert.equal(holdBackPartialMark(long), long)
})

test('golden stream: no prefix of the stream ever shows raw marker syntax; the final equals the reloaded text', () => {
  const live = 'A margem caiu 3,3 p.p.[[S1]] por frete[[S2, S1]]. Restam [[?u1|0,2 p.p.]] sem explicação[[S9]].'
  const sources = [src('S1', null), src('S2', null)]
  const RAW = /\[\[|\{\{(cite|unc)|\[\?|\]\]/
  for (let i = 0; i <= live.length; i++) {
    const prefix = live.slice(0, i)
    const ctx = { ...ctxOf(sources, [UNC_BLOCK]), numbers: liveNumbers(prefix, sources) }
    assert.doesNotMatch(visibleText(prefix, ctx, true), RAW, `offset ${i}: ${JSON.stringify(prefix)}`)
  }
  const liveCtx = { ...ctxOf(sources, [UNC_BLOCK]), numbers: liveNumbers(live, sources) }
  const persisted = 'A margem caiu 3,3 p.p.{{cite:1}} por frete{{cite:2,1}}. Restam {{unc:u1|0,2 p.p.}} sem explicação.'
  const finalCtx = ctxOf([src('S1', 1), src('S2', 2)], [UNC_BLOCK])
  assert.equal(visibleText(live, liveCtx, false), visibleText(persisted, finalCtx, false))
})

test('an old message with {{cite:n}} and no sources renders nothing for the chip and keeps the text', () => {
  const ctx = ctxOf([])
  assert.equal(visibleText('Vendas subiram.{{cite:1}} Fim {{unc:u1|3 %}}.', ctx, false), 'Vendas subiram. Fim 3 %.')
})

test('an uncertainty mark without a matching item is plain text; with one it is a mark part', () => {
  assert.equal(uncItemsFromBlocks([]).size, 0)
  const items = uncItemsFromBlocks([{ type: 'chart' }, UNC_BLOCK])
  assert.equal(items.get('u1')?.confidence, 'medium')
  assert.equal(items.get('u1')?.reviewBy, '2026-11-30')
  assert.equal(visibleText('v [[?u2|9 %]] w', ctxOf([], [UNC_BLOCK]), false), 'v 9 % w')
})

test('uncItemsFromBlocks drops items without label or reason and clamps confidence to low|medium', () => {
  const items = uncItemsFromBlocks([
    { type: 'uncertainty', items: [{ id: 'u1', label: 'a', reason: '', confidence: 'low' }, { id: 'u2', label: 'b', reason: 'r', confidence: 'high' }, { id: 'u3', label: 'c', reason: 'r', confidence: 'low' }] },
  ])
  assert.deepEqual([...items.keys()], ['u3'])
})

test('safeHttpUrl accepts http(s) only', () => {
  assert.equal(safeHttpUrl('https://example.com/a?b=1'), 'https://example.com/a?b=1')
  assert.equal(safeHttpUrl('javascript:alert(1)'), null)
  assert.equal(safeHttpUrl('data:text/html,x'), null)
  assert.equal(safeHttpUrl(undefined), null)
  assert.equal(safeHttpUrl('not a url'), null)
})

// --- merged from citationMarks.qa-review.test.ts (QA round; kept verbatim, wrapped so its helpers stay scoped) ---
describe('qa-review', () => {
// QA C4 r1: the live hold-back follows the marker grammar, not a fixed length: a valid unfinished marker of
// any length the parser accepts (24 ids, value <= 40 characters) never shows raw syntax at any offset.

const ids = Array.from({ length: 24 }, (_, i) => i + 1)

test('every partial live citation naming the 24 permitted sources stays hidden while streaming', () => {
  const marker = `[[${ids.map((n) => `S${n}`).join(',')}]]`
  for (let i = 0; i < marker.length; i++) {
    const partial = `Answer ${marker.slice(0, i)}`
    assert.doesNotMatch(holdBackPartialMark(partial), /\[\[|\]\]/, `offset ${i}`)
  }
})

test('every partial persisted citation naming the 24 permitted sources stays hidden while streaming', () => {
  const marker = `{{cite:${ids.join(',')}}}`
  for (let i = 0; i < marker.length; i++) {
    const partial = `Answer ${marker.slice(0, i)}`
    assert.doesNotMatch(holdBackPartialMark(partial), /\{\{|\}\}/, `offset ${i}`)
  }
})

test('every partial uncertainty mark, with the longest value the parser accepts, stays hidden', () => {
  const value = 'v'.repeat(40)
  for (const marker of [`[[?u12|${value}]]`, `{{unc:u12|${value}}}`, `[[ S1 , S2 ]]`]) {
    for (let i = 0; i < marker.length; i++) {
      assert.doesNotMatch(holdBackPartialMark(`Answer ${marker.slice(0, i)}`), /\[\[|\]\]|\{\{|\}\}/, `${marker} offset ${i}`)
    }
  }
})

test('prose that merely starts like a marker is not held back forever', () => {
  assert.equal(holdBackPartialMark('Veja [[nota de rodapé sobre o tema'), 'Veja [[nota de rodapé sobre o tema')
  assert.equal(holdBackPartialMark('Mapa {{ chave: valor'), 'Mapa {{ chave: valor')
})
})
