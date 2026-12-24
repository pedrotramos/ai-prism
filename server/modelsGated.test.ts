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

test('a malformed endpoint response does not make an unserved gated model the default', async () => {
  const expected = ['databricks-claude-sonnet-5-5', 'custom-x']
  const malformed = { endpoints: [{ id: 'databricks-claude-sonnet-5-6' }] } as unknown as { id: string }[]
  assert.deepEqual(ids(await dropUnservedGated(list, 't', async () => malformed)), expected)
})

test('a workspace that serves 5.6 prefers it first even when the static order has 5.5 first', async () => {
  const stat = [{ id: 'databricks-claude-sonnet-5-5' }, { id: 'databricks-claude-opus-5-5' }, { id: 'databricks-claude-sonnet-5-6' }, { id: 'databricks-claude-opus-5-6' }, { id: 'custom-x' }]
  const out = await dropUnservedGated(stat, 't', async () => [{ id: 'databricks-claude-sonnet-5-6' }, { id: 'databricks-claude-opus-5-6' }, { id: 'databricks-claude-sonnet-5-5' }, { id: 'databricks-claude-opus-5-5' }])
  assert.deepEqual(ids(out), ['databricks-claude-sonnet-5-6', 'databricks-claude-opus-5-6', 'databricks-claude-sonnet-5-5', 'databricks-claude-opus-5-5', 'custom-x'])
})

test('the static catalog never starts with a gated model', async () => {
  const { MODELS } = await import('./llm.ts')
  assert.ok(!MODELS[0]!.gated)
  assert.ok(!MODELS.find((m) => m.modality !== 'image')!.gated)
})
