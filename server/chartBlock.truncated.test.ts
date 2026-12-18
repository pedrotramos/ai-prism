// A map the model sent with more rows than its cap reaches the chat with the count of rows that were not drawn (C6 QA r1): the shell shows a note, never silence.
//   node --test server/chartBlock.truncated.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { resolveChartBlock } from './chartBlock.ts'

const points = (n: number) => Array.from({ length: n }, (_, i) => [-23 + (i % 40) * 0.01, -46 + Math.floor(i / 40) * 0.01, i + 1])
const raw = (n: number) => ({ type: 'chart', spec: { v: 2, type: 'pointmap', data: { geo: points(n) }, format: { title: 'Lojas' } } })
const run = (n: number) => resolveChartBlock(raw(n), new Map(), (s) => s)

test('a pointmap over its cap stores how many rows were not drawn', () => {
  const r = run(560)!
  assert.equal(r.block.truncated, 60)
  assert.equal((r.block.spec as { data: { geo: unknown[] } }).data.geo.length, 500)
  assert.deepEqual(r.report.issues.map((i) => i.code), ['too_many_points'])
})

test('a map within its cap carries no truncation field', () => {
  assert.ok(!('truncated' in run(20)!.block))
})
