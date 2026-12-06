// stampChartIds: the address of a chart block in a chat message (c:<messageId>:<n>), pure.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { stampChartIds } from './chartIds.ts'

test('every chart block gets c:<id>:<n>, n counting only the charts; other kinds are untouched; the input is not mutated', () => {
  const input = [{ type: 'insight' }, { type: 'chart', v: 2 }, { type: 'table' }, { type: 'chart', v: 2, fatal: true }]
  const out = stampChartIds(input, 42)
  assert.deepEqual(out.map((b) => (b as { chartId?: string }).chartId), [undefined, 'c:42:0', undefined, 'c:42:1'])
  assert.equal((input[1] as { chartId?: string }).chartId, undefined)
})

test('no chart block: the very same array comes back (nothing to write)', () => {
  const input = [{ type: 'insight' }]
  assert.equal(stampChartIds(input, 1), input)
  assert.equal(stampChartIds([], 1).length, 0)
})
