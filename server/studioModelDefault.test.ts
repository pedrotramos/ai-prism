import { test } from 'node:test'
import assert from 'node:assert/strict'
import { defaultModelId } from './domains/agents/routes/studioAgents.ts'

test('a fresh Studio run does not default to a gated model before catalog loading', async () => {
  assert.equal(await defaultModelId(), 'databricks-claude-sonnet-5-5')
})
