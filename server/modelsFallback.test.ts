import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MODELS } from './llm.ts'
import { getUserModels, resolveModelId } from './models.ts'

test('a failed model-catalog lookup cannot expose gated models as the default', async () => {
  const models = await getUserModels({ email: 'qa@example.test', token: 'invalid' })
  const gatedIds = new Set(MODELS.filter((model) => model.gated).map((model) => model.id))
  assert.equal(models.some((model) => gatedIds.has(model.id)), false)
  assert.equal(resolveModelId(), 'databricks-claude-sonnet-5-5')
})
