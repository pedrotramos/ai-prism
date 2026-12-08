// extractPrismBlocks closes a fence whose JSON lacks only its trailing closers (`}` / `]`) before the closing ``` (model slip, CH9 eval: ~2% of answers);
// anything else drops exactly as before.
import test from 'node:test'
import assert from 'node:assert/strict'
import { extractPrismBlocks } from './blocks.ts'

const fence = (json: string, tail = '\n```') => '```prism-block\n' + json + tail
const BAR = '{"type":"chart","v":2,"spec":{"type":"bar","data":{"series":[{"name":"R","data":[{"label":"a","value":1},{"label":"b","value":2}]}]}'

test('one missing closing brace at the fence end is added', () => {
  const r = extractPrismBlocks('Antes.\n\n' + fence(BAR + ',"format":{"title":"T"}}') + '\n\nDepois.', [])
  assert.equal(r.blocks.length, 1)
  assert.equal((r.blocks[0] as { spec: { type: string } }).spec.type, 'bar')
  assert.equal(r.content, 'Antes.\n\n{{block:0}}\n\nDepois.')
})

test('two missing closers, mixed array and object, are added in order', () => {
  const r = extractPrismBlocks(fence('{"type":"chart","v":2,"spec":{"type":"bar","data":{"series":[{"name":"R","data":[{"label":"a","value":1}]'), [])
  assert.equal(r.blocks.length, 1)
  const two = extractPrismBlocks(fence(BAR + '}'), []) 
  assert.equal(two.blocks.length, 1)
})

test('braces and brackets inside strings are not counted', () => {
  const r = extractPrismBlocks(fence(BAR + ',"format":{"title":"a } b { c ] [ ``` d"}}'), [])
  assert.equal(r.blocks.length, 1)
  assert.equal((r.blocks[0] as { spec: { format: { title: string } } }).spec.format.title, 'a } b { c ] [ ``` d')
})

test('truncated mid-value, an unterminated string, or no closing fence still drop', () => {
  assert.equal(extractPrismBlocks(fence('{"type":"chart","v":2,"spec":{"type":"bar","data":{"series":[{"name":"R","data":[{"label":"a","value":'), []).blocks.length, 0)
  assert.equal(extractPrismBlocks(fence('{"type":"chart","v":2,"spec":{"type":"bar","title":"abc'), []).blocks.length, 0)
  const noFence = extractPrismBlocks('```prism-block\n' + BAR + '}', [])
  assert.equal(noFence.blocks.length, 0)
  assert.equal(noFence.content, '')
})

test('garbage that no closers can fix drops; a stray closer is not "fixed"', () => {
  assert.equal(extractPrismBlocks(fence('{"type":"chart" "v":2'), []).blocks.length, 0)
  assert.equal(extractPrismBlocks(fence('{"a":1]'), []).blocks.length, 0)
})

test('no prose leaks into a recovered block, and prose with braces after the fence stays prose', () => {
  const r = extractPrismBlocks(fence(BAR + '}') + '\n\nUse {x} e [y] depois.', [])
  assert.equal(r.blocks.length, 1)
  assert.equal(r.content, '{{block:0}}\n\nUse {x} e [y] depois.')
  assert.ok(!JSON.stringify(r.blocks[0]).includes('Use {x}'))
})

test('a balanced fence is untouched, and so is one followed by a second fence', () => {
  const ok = BAR + '}}'
  const r = extractPrismBlocks(fence(ok) + '\n\ntexto\n\n' + fence(ok.replace('"R"', '"S"')), [])
  assert.equal(r.blocks.length, 2)
})
