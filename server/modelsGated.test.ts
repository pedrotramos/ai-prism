import { test } from 'node:test'
import assert from 'node:assert/strict'
import { dropUnservedGated } from './models.ts'

const list = [{ id: 'databricks-claude-sonnet-5-6' }, { id: 'databricks-claude-opus-5-6' }, { id: 'databricks-claude-sonnet-5-5' }, { id: 'custom-x' }]
const ids = (l: { id: string }[]) => l.map((m) => m.id)

test('a workspace that does not serve 5.6 loses it, so the default is the first served model (5.5)', async () => {
  const out = await dropUnservedGated(list, 't', async () => [{ id: 'databricks-claude-sonnet-5-5' }])
  assert.deepEqual(ids(out), ['databricks-claude-sonnet-5-5', 'custom-x'])
})
test('a workspace that serves 5.6 keeps it first', async () => {
  const out = await dropUnservedGated(list, 't', async () => [{ id: 'databricks-claude-sonnet-5-6' }, { id: 'databricks-claude-sonnet-5-5' }])
  assert.deepEqual(ids(out), ['databricks-claude-sonnet-5-6', 'databricks-claude-sonnet-5-5', 'custom-x'])
})

test('an empty endpoint list does not make an unserved gated model the default', async () => {
  const expected = ['databricks-claude-sonnet-5-5', 'custom-x']
  assert.deepEqual(ids(await dropUnservedGated(list, 't', async () => [])), expected)
})

test('a failed endpoint list does not make an unserved gated model the default', async () => {
  const expected = ['databricks-claude-sonnet-5-5', 'custom-x']
  assert.deepEqual(ids(await dropUnservedGated(list, 't', async () => { throw new Error('boom') })), expected)
})
