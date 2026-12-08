import test from 'node:test'
import assert from 'node:assert/strict'
import { runGraph } from './checkedRun.ts'
import type { RunDeps } from './runner.ts'

test('an approval answered after maxWaitMs never invokes the guarded side effect', async () => {
  let now = 0
  let toolInvocations = 0
  const graph = {
    nodes: [
      { id: 'trigger', type: 'trigger_chat', config: {} },
      { id: 'agent', type: 'agent', config: { instructions: '', prompt: 'send', tools: [{ kind: 'web-fetch' }] } },
      { id: 'reply', type: 'output_reply', config: { template: '{{agent.output}}' } },
    ],
    edges: [{ source: 'trigger', target: 'agent' }, { source: 'agent', target: 'reply' }],
  }
  const deps: RunDeps = {
    now: () => now,
    setTimer: () => 1,
    clearTimer: () => {},
    llm: async () => ({ text: 'done', usage: { prompt_tokens: 0, completion_tokens: 0 } }),
    agent: async (_cfg, opts) => {
      const approved = await opts.approveCall({ nodeId: 'agent', kind: 'web-fetch', target: 'external', sends: true, payload: { query: 'private data' } })
      if (approved) toolInvocations++
      return { text: 'done', usage: { prompt_tokens: 0, completion_tokens: 0 } }
    },
    requestApproval: async () => {
      now = 101
      return 'approve'
    },
  }

  const result = await runGraph(graph, {
    trigger: 'chat',
    input: 'private data',
    ctx: { email: 'user@example.com', token: 'token', lang: 'en' },
    deps,
    limits: { nodeTimeoutMs: 500, runTimeoutMs: 1000, maxWaitMs: 100 },
  })

  assert.equal(toolInvocations, 0, `expired approval allowed a side effect before ${result.status}/${result.errorCode}`)
  assert.equal(result.status, 'failed')
  assert.equal(result.errorCode, 'approval_timeout')
})
