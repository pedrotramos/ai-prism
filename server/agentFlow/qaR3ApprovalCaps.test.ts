import test from 'node:test'
import assert from 'node:assert/strict'
import { runGraph } from './checkedRun.ts'
import type { RunDeps } from './runner.ts'

const base = { trigger: 'chat' as const, input: 'input', ctx: { email: 'user@example.com', token: 'token', lang: 'en' as const } }
const usage = { prompt_tokens: 0, completion_tokens: 0 }

async function waitFor(condition: () => boolean, description: string, timeoutMs = 1000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${description}`)
    await new Promise<void>((resolve) => setTimeout(resolve, 10))
  }
}

test('a long per-call approval is excluded from the agent node timeout with a real clock', async () => {
  const graph = {
    nodes: [
      { id: 'trigger', type: 'trigger_chat', config: {} },
      { id: 'agent', type: 'agent', config: { instructions: '', prompt: 'send', tools: [{ kind: 'web-fetch' }] } },
      { id: 'reply', type: 'output_reply', config: { template: '{{agent.output}}' } },
    ],
    edges: [{ source: 'trigger', target: 'agent' }, { source: 'agent', target: 'reply' }],
  }
  const deps: RunDeps = {
    now: () => Date.now(),
    llm: async () => ({ text: 'done', usage }),
    agent: async (_cfg, opts) => {
      await opts.approveCall({ nodeId: 'agent', kind: 'web-fetch', target: 'example.test', sends: true, payload: {} })
      return { text: 'done', usage }
    },
    requestApproval: async () => {
      const startedAt = Date.now()
      await waitFor(() => Date.now() - startedAt >= 60, 'approval wait to exceed the node timeout')
      return 'approve'
    },
  }

  const result = await runGraph(graph, { ...base, deps, limits: { nodeTimeoutMs: 20, runTimeoutMs: 1000 } })
  assert.equal(result.status, 'succeeded', `unexpected ${result.status}/${result.errorCode}`)
})

test('a second per-call approval still pauses the same agent node clock', async () => {
  const graph = {
    nodes: [
      { id: 'trigger', type: 'trigger_chat', config: {} },
      { id: 'agent', type: 'agent', config: { instructions: '', prompt: 'send', tools: [{ kind: 'web-fetch' }] } },
      { id: 'reply', type: 'output_reply', config: { template: '{{agent.output}}' } },
    ],
    edges: [{ source: 'trigger', target: 'agent' }, { source: 'agent', target: 'reply' }],
  }
  let approvals = 0
  const deps: RunDeps = {
    now: () => Date.now(),
    llm: async () => ({ text: 'done', usage }),
    agent: async (_cfg, opts) => {
      for (let i = 0; i < 2; i++) {
        await opts.approveCall({ nodeId: 'agent', kind: 'web-fetch', target: `example-${i}.test`, sends: true, payload: {} })
      }
      return { text: 'done', usage }
    },
    requestApproval: async () => {
      approvals++
      if (approvals === 1) return 'approve'
      const startedAt = Date.now()
      await waitFor(() => Date.now() - startedAt >= 60, 'second approval wait to exceed the node timeout')
      return 'approve'
    },
  }

  const result = await runGraph(graph, { ...base, deps, limits: { nodeTimeoutMs: 20, runTimeoutMs: 1000 } })
  assert.equal(result.status, 'succeeded', `unexpected ${result.status}/${result.errorCode}`)
})

test('overlapping approvals do not double-spend the shared run-time pause', async () => {
  const nodes = [
    { id: 'trigger', type: 'trigger_chat', config: {} },
    { id: 'agent_a', type: 'agent', config: { instructions: '', prompt: 'send', tools: [{ kind: 'web-fetch' }] } },
    { id: 'agent_b', type: 'agent', config: { instructions: '', prompt: 'send', tools: [{ kind: 'web-fetch' }] } },
    { id: 'merge', type: 'merge', config: {} },
    ...Array.from({ length: 5 }, (_, i) => ({ id: `llm_${i}`, type: 'llm', config: { prompt: 'continue' } })),
    { id: 'reply', type: 'output_reply', config: { template: '{{llm_4.output}}' } },
  ]
  const edges = [
    { source: 'trigger', target: 'agent_a' },
    { source: 'trigger', target: 'agent_b' },
    { source: 'agent_a', target: 'merge' },
    { source: 'agent_b', target: 'merge' },
    { source: 'merge', target: 'llm_0' },
    ...Array.from({ length: 4 }, (_, i) => ({ source: `llm_${i}`, target: `llm_${i + 1}` })),
    { source: 'llm_4', target: 'reply' },
  ]
  const graph = { nodes, edges }
  const clock = { now: 0 }
  const approvalResolvers: ((decision: 'approve') => void)[] = []
  let resolveBothStarted!: () => void
  const bothApprovalsStarted = new Promise<void>((resolve) => { resolveBothStarted = resolve })
  let llmCalls = 0
  const deps: RunDeps = {
    now: () => clock.now,
    llm: async () => {
      llmCalls++
      clock.now += 20
      return { text: 'continued', usage }
    },
    agent: async (_cfg, opts) => {
      await opts.approveCall({ nodeId: opts.nodeId, kind: 'web-fetch', target: opts.nodeId, sends: true, payload: {} })
      return { text: 'sent', usage }
    },
    requestApproval: () => new Promise((resolve) => {
      approvalResolvers.push(resolve)
      if (approvalResolvers.length === 2) {
        clock.now += 40
        resolveBothStarted()
      }
    }),
  }
  const running = runGraph(graph, { ...base, deps, limits: { nodeTimeoutMs: 500, runTimeoutMs: 50 } })
  await bothApprovalsStarted
  for (const resolve of approvalResolvers) resolve('approve')

  const result = await running
  assert.equal(result.errorCode, 'run_timeout')
  assert.equal(llmCalls, 3)
})
