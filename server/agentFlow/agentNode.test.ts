// item 11 / T3: the `agent` node. It reuses runModelToolLoop with the tools buildToolDefs gives the INVOKER (their
// token, their policy), at depth 1, with outward sends withheld unless a prior approval node was approved.
import test from 'node:test'
import assert from 'node:assert/strict'
import { runAgentNode } from './agentNode.ts'
import type { AgentNodeDeps } from './agentNode.ts'

const def = (name: string) => ({ type: 'function', function: { name } })

function mk(resolverKinds: Record<string, Record<string, unknown>>) {
  const calls: { build: unknown[][]; loop: Record<string, unknown>[] } = { build: [], loop: [] }
  const deps: AgentNodeDeps = {
    buildToolDefs: async (...a: unknown[]) => {
      calls.build.push(a)
      return { tools: Object.keys(resolverKinds).map(def), resolvers: new Map(Object.entries(resolverKinds)) }
    },
    runModelToolLoop: async (p: Record<string, unknown>) => {
      calls.loop.push(p)
      return { answer: 'antes\n\n{{toolcall:c1}}\n\nresposta', usage: { prompt_tokens: 5, completion_tokens: 7 }, error: null, cancelled: false }
    },
  }
  return { deps, calls }
}
const ctx = { email: 'a@x.com', token: 'obo-token', lang: 'pt' as const }
const cfg = { instructions: 'Seja breve.', prompt: 'Pergunta: {{x}}', tools: [{ kind: 'genie-one' }, { kind: 'agent', key: 'studio:9' }] }
const o = (over = {}) => ({ signal: new AbortController().signal, sendsApproved: false, model: 'm', ...over })

test('tools come from buildToolDefs with the invoker token and email; an agent ref is never forwarded (depth 1)', async () => {
  const { deps, calls } = mk({ g: { kind: 'genie-one' } })
  await runAgentNode(cfg, 'Pergunta: 1', ctx, deps, o())
  const [refs, token, email] = calls.build[0] as [{ kind: string }[], string, string]
  assert.deepEqual(refs.map((r) => r.kind), ['genie-one'])
  assert.equal(token, 'obo-token')
  assert.equal(email, 'a@x.com')
})

test('a resolver of kind agent that buildToolDefs returned anyway is dropped from both the defs and the resolvers', async () => {
  const { deps, calls } = mk({ g: { kind: 'genie-one' }, ag: { kind: 'agent' } })
  await runAgentNode(cfg, 'p', ctx, deps, o())
  const p = calls.loop[0]! as { toolDefs: { function: { name: string } }[]; toolResolvers: Map<string, unknown> }
  assert.deepEqual(p.toolDefs.map((d) => d.function.name), ['g'])
  assert.deepEqual([...p.toolResolvers.keys()], ['g'])
})

test('outward sends are withheld unless the sends were approved', async () => {
  const kinds = { g: { kind: 'genie-one' }, w: { kind: 'web-fetch' }, m: { kind: 'mcp-external' }, ro: { kind: 'mcp-external', readOnly: true } }
  const a = mk(kinds)
  await runAgentNode(cfg, 'p', ctx, a.deps, o({ sendsApproved: false }))
  assert.deepEqual((a.calls.loop[0]!.toolDefs as { function: { name: string } }[]).map((d) => d.function.name), ['g', 'ro'])
  const b = mk(kinds)
  await runAgentNode(cfg, 'p', ctx, b.deps, o({ sendsApproved: true }))
  assert.deepEqual((b.calls.loop[0]!.toolDefs as { function: { name: string } }[]).map((d) => d.function.name), ['g', 'w', 'm', 'ro'])
})

test('with nothing left, the loop runs with no tools (null), not an empty list', async () => {
  const { deps, calls } = mk({ w: { kind: 'web-fetch' } })
  await runAgentNode(cfg, 'p', ctx, deps, o())
  assert.equal(calls.loop[0]!.toolDefs, null)
  assert.equal(calls.loop[0]!.toolResolvers, null)
})

test('the loop gets its own message list: instructions as system, the rendered prompt as user; a headless response that is never ended', async () => {
  const { deps, calls } = mk({ g: { kind: 'genie-one' } })
  const sig = new AbortController().signal
  await runAgentNode(cfg, 'Pergunta: 1', ctx, deps, o({ signal: sig }))
  const p = calls.loop[0]! as { apiMessages: { role: string; content: string }[]; res: { writableEnded: boolean }; signal: AbortSignal; req: { token: string; email: string }; sessionId: unknown }
  assert.deepEqual(p.apiMessages.map((m) => m.role), ['system', 'user'])
  assert.match(p.apiMessages[0]!.content, /Seja breve\./)
  assert.equal(p.apiMessages[1]!.content, 'Pergunta: 1')
  assert.equal(p.res.writableEnded, false)
  assert.equal(p.signal, sig)
  assert.equal(p.req.token, 'obo-token')
  assert.equal(p.sessionId, null)
})

test('the result is the answer without chip markers, plus the usage; tool results are marked as data in the system text', async () => {
  const { deps, calls } = mk({ g: { kind: 'genie-one' } })
  const r = await runAgentNode(cfg, 'p', ctx, deps, o())
  assert.equal(r.text, 'antes\n\nresposta')
  assert.deepEqual(r.usage, { prompt_tokens: 5, completion_tokens: 7 })
  assert.match((calls.loop[0]!.apiMessages as { content: string }[])[0]!.content, /dados|data/i)
})

test('a loop error or a cancel is thrown, so the runner records the step as failed', async () => {
  const { deps } = mk({})
  deps.runModelToolLoop = async () => ({ answer: '', usage: { prompt_tokens: 0, completion_tokens: 0 }, error: new Error('modelo caiu'), cancelled: false })
  await assert.rejects(runAgentNode(cfg, 'p', ctx, deps, o()), /modelo caiu/)
  deps.runModelToolLoop = async () => ({ answer: '', usage: { prompt_tokens: 0, completion_tokens: 0 }, error: null, cancelled: true })
  await assert.rejects(runAgentNode(cfg, 'p', ctx, deps, o()), /cancel/i)
})
