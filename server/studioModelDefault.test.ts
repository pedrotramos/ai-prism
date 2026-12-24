import { test } from 'node:test'
import assert from 'node:assert/strict'
import { defaultModelId } from './domains/agents/routes/studioAgents.ts'

test('a fresh Studio run does not default to a gated model with a cold or unreadable catalog', async () => {
  assert.equal(await defaultModelId({ email: 'qa@example.test', token: 'invalid' }), 'databricks-claude-sonnet-5-5')
})
