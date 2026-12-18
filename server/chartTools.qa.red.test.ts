import test from 'node:test'
import assert from 'node:assert/strict'
import { applyChartEdit, isChatChartId, readChatChartTx } from './chartTools.ts'

const stored = {
  v: 2 as const,
  type: 'bar' as const,
  data: { series: [{ name: 'S', data: [{ label: 'A', value: 1 }] }] },
  format: { title: 'Old', axes: { y: { title: 'Y', zero: true } } },
}

test('a null-valued data key at the format root is still refused', () => {
  const result = applyChartEdit(stored, { format: { data: null } })
  assert.equal(result.ok, false)
  assert.ok(result.issues.some((issue) => issue.code === 'unknown_key'))
})

test('a null-valued data key cannot accompany a valid format edit', () => {
  const result = applyChartEdit(stored, { format: { title: 'New', data: null } })
  assert.equal(result.ok, false)
  assert.ok(result.issues.some((issue) => issue.code === 'unknown_key'))
})

test('a nested null-valued data key is still refused', () => {
  const result = applyChartEdit(stored, { format: { axes: { y: { data: null } } } })
  assert.equal(result.ok, false)
  assert.ok(result.issues.some((issue) => issue.code === 'unknown_key'))
})

test('a BIGINT-valid 19-digit message id is accepted', () => {
  assert.equal(isChatChartId('c:9223372036854775807:0'), true)
})

test('a BIGINT-valid 19-digit session id can read its chart', async () => {
  const client = {
    query: async () => ({ rows: [{ blocks: [{ type: 'chart', v: 2, spec: stored, chartId: 'c:41:0' }] }] }),
  }
  const result = await readChatChartTx(client as never, 'a@test.invalid', '9223372036854775807', 'c:41:0')
  assert.deepEqual(result, stored)
})
