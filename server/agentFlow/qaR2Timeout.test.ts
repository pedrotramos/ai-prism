import test from 'node:test'
import assert from 'node:assert/strict'
import { runGraph } from './checkedRun.ts'
import type { RunDeps } from './runner.ts'

const graph = {
  nodes: [
    { id: 'trigger', type: 'trigger_chat', config: {} },
    { id: 'approval', type: 'approval', config: {} },
    { id: 'agent', type: 'agent', config: { instructions: '', prompt: 'send {{input}}', tools: [{ kind: 'web-fetch' }] } },
    { id: 'reply', type: 'output_reply', config: { template: '{{agent.output}}' } },
  ],
  edges: [
    { source: 'trigger', target: 'approval' },
    { source: 'approval', target: 'agent' },
    { source: 'agent', target: 'reply' },
  ],
}

test('a per-call approval wait does not consume the agent node timeout', async () => {
  let approvalCallStarted!: () => void
  let resolveCallApproval: (decision: 'approve' | 'reject') => void = () => {}
  let requestCount = 0
  const started = new Promise<void>((resolve) => { approvalCallStarted = resolve })
  const deps: RunDeps = {
    now: () => 0,
    llm: async () => ({ text: 'done', usage: { prompt_tokens: 0, completion_tokens: 0 } }),
    agent: async (_cfg, opts) => {
      await opts.approveCall({ nodeId: 'agent', kind: 'web-fetch', target: 'x.example', sends: true, payload: { url: 'https://x.example' } })
      return { text: 'done', usage: { prompt_tokens: 0, completion_tokens: 0 } }
    },
    requestApproval: async () => {
      requestCount++
      if (requestCount === 1) return 'approve'
      approvalCallStarted()
      return new Promise((resolve) => { resolveCallApproval = resolve })
    },
  }
  const running = runGraph(graph, {
    trigger: 'chat',
    input: 'private data',
    ctx: { email: 'user@example.com', token: 'obo', lang: 'en' },
    deps,
    limits: { nodeTimeoutMs: 20, runTimeoutMs: 1000 },
  })

  await started
  let timer: ReturnType<typeof setTimeout> | undefined
  const outcome = await Promise.race([
    running.then((result) => ({ result })),
    new Promise<{ pending: true }>((resolve) => { timer = setTimeout(() => resolve({ pending: true }), 80) }),
  ])
  if (timer) clearTimeout(timer)
  resolveCallApproval('approve')

  assert.ok('pending' in outcome, `agent resolved before user response: ${'result' in outcome ? `${outcome.result.status}/${outcome.result.errorCode}` : 'unknown'}`)
  const result = await running
  assert.equal(result.status, 'succeeded')
})
