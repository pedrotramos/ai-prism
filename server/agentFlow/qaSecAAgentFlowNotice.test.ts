import test from 'node:test'
import assert from 'node:assert/strict'
import { runAgentNode, defaultAgentNodeDeps } from './agentNode.ts'

test('C-03: an agent-flow result includes the localized degraded-policy notice', async () => {
  assert.ok(process.env.PGPORT, 'set PGPORT to the owned local PostgreSQL port')
  assert.ok(!['5432', '55432', '5871', '55991'].includes(process.env.PGPORT), 'refuse reserved PostgreSQL ports')
  process.env.PGHOST = '127.0.0.1'
  process.env.PGUSER = 'ai_prism'
  process.env.PGDATABASE = 'ai_prism_qa_missing_policy'
  process.env.PGSSLMODE = 'disable'
  delete process.env.DATABRICKS_CLIENT_ID
  delete process.env.DATABRICKS_CLIENT_SECRET

  const deps = {
    ...defaultAgentNodeDeps,
    runModelToolLoop: async () => ({
      answer: 'The requested answer.',
      usage: { prompt_tokens: 0, completion_tokens: 0 },
      error: null,
      cancelled: false,
    }),
  }
  const result = await runAgentNode(
    { instructions: '', tools: [{ kind: 'uc' }] },
    'question',
    { email: 'qa@example.com', token: 'token', lang: 'en' },
    deps,
    { signal: new AbortController().signal, sendsApproved: false, model: 'test' },
  )

  assert.match(result.text, /temporarily unavailable/i)
})
