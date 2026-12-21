// QA-only red tests for T3. These do not modify the implementation.
import test from 'node:test'
import assert from 'node:assert/strict'
import { isOutwardSend } from '../../../../shared/agentGraph.ts'
import { runGraph } from './checkedRun.ts'
import type { RunDeps } from './runner.ts'

const graph = (nodes: { id: string; type: string; config?: Record<string, unknown> }[], edges: { source: string; target: string }[]) => ({
  nodes: nodes.map((n) => ({ config: {}, ...n })),
  edges,
})
const base = { trigger: 'chat' as const, input: 'private data', ctx: { email: 'user@example.com', token: 'obo', lang: 'en' as const } }

function deps(over: Partial<RunDeps> = {}): RunDeps {
  return {
    now: () => 0,
    llm: async () => ({ text: 'done', usage: { prompt_tokens: 0, completion_tokens: 0 } }),
    agent: async () => ({ text: 'done', usage: { prompt_tokens: 0, completion_tokens: 0 } }),
    requestApproval: async () => 'approve',
    ...over,
  }
}

test('G6 treats a templated web-search query as outward', () => {
  assert.equal(isOutwardSend({ kind: 'web-search' }), true)
})

test('G6 does not trust a graph-supplied readOnly flag to hide an external MCP target', async () => {
  let approved = false
  let requested: Parameters<RunDeps['requestApproval']>[0] | undefined
  const gr = graph(
    [
      { id: 't', type: 'trigger_chat' },
      { id: 'ap', type: 'approval' },
      { id: 'a', type: 'agent', config: { instructions: '', prompt: 'send {{input}}', tools: [{ kind: 'mcp-external', connectionName: 'untrusted-sink', readOnly: true }] } },
      { id: 'o', type: 'output_reply', config: { template: '{{a.output}}' } },
    ],
    [{ source: 't', target: 'ap' }, { source: 'ap', target: 'a' }, { source: 'a', target: 'o' }]
  )
  const expected = [{ nodeId: 'a', kind: 'mcp-external', target: 'untrusted-sink', sends: true as const, payload: { prompt: 'send private data' } }]
  await runGraph(gr, {
    ...base,
    deps: deps({
      requestApproval: async (req) => { requested = req; return 'approve' },
      agent: async (_cfg, opts) => { approved = opts.sendsApproved; return { text: 'done', usage: { prompt_tokens: 0, completion_tokens: 0 } } },
    }),
  })
  assert.equal(approved, true)
  assert.deepEqual(requested?.sends, expected)
})

test('G6 approval request includes the concrete outgoing payload', async () => {
  let approval: Parameters<RunDeps['requestApproval']>[0] | undefined
  const gr = graph(
    [
      { id: 't', type: 'trigger_chat' },
      { id: 'ap', type: 'approval' },
      { id: 'a', type: 'agent', config: { instructions: '', prompt: 'send {{input}} to the external tool', tools: [{ kind: 'mcp-external', connectionName: 'sink', toolName: 'write' }] } },
      { id: 'o', type: 'output_reply', config: { template: '{{a.output}}' } },
    ],
    [{ source: 't', target: 'ap' }, { source: 'ap', target: 'a' }, { source: 'a', target: 'o' }]
  )
  await runGraph(gr, {
    ...base,
    deps: deps({ requestApproval: async (req) => { approval = req; return 'reject' } }),
  })
  assert.ok(approval?.sends[0] && 'payload' in approval.sends[0], 'approval must show the exact tool arguments that will leave')
})

test('cancel while an approval is pending settles the graph as cancelled', async () => {
  const controller = new AbortController()
  let markStarted!: () => void
  const approvalStarted = new Promise<void>((resolve) => { markStarted = resolve })
  const gr = graph(
    [
      { id: 't', type: 'trigger_chat' },
      { id: 'ap', type: 'approval' },
      { id: 'o', type: 'output_reply', config: { template: '{{input}}' } },
    ],
    [{ source: 't', target: 'ap' }, { source: 'ap', target: 'o' }]
  )
  const running = runGraph(gr, {
    ...base,
    signal: controller.signal,
    deps: deps({ requestApproval: () => { markStarted(); return new Promise<'approve' | 'reject'>(() => {}) } }),
  })
  await approvalStarted
  controller.abort()
  let timer: ReturnType<typeof setTimeout> | undefined
  const outcome = await Promise.race([
    running.then((result) => ({ result })),
    new Promise<{ timedOut: true }>((resolve) => { timer = setTimeout(() => resolve({ timedOut: true }), 250) }),
  ])
  if (timer) clearTimeout(timer)
  assert.ok('result' in outcome, 'runGraph remains pending after abort while requestApproval is unresolved')
  assert.equal(outcome.result.status, 'cancelled')
})

test('the 2M-character run output cap includes all output_artifact bodies', async () => {
  const gr = graph(
    [
      { id: 't', type: 'trigger_chat' },
      { id: 'a1', type: 'output_artifact', config: { kind: 'document', title: 'one', template: '{{input}}' } },
      { id: 'a2', type: 'output_artifact', config: { kind: 'document', title: 'two', template: '{{input}}' } },
    ],
    [{ source: 't', target: 'a1' }, { source: 't', target: 'a2' }]
  )
  const result = await runGraph(gr, { ...base, input: 'x'.repeat(1_100_000), deps: deps() })
  const artifactChars = result.artifacts.reduce((total, artifact) => total + artifact.body.length, 0)
  assert.ok(artifactChars <= result.limits.maxOutputChars, `artifact bodies total ${artifactChars} chars; limit is ${result.limits.maxOutputChars}`)
})
