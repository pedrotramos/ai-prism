import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { runAgentNode, defaultAgentNodeDeps } from './agentNode.ts'
import type { AgentNodeDeps } from './agentNode.ts'

// item 11 / T3: the `agent` node. It reuses runModelToolLoop with the tools buildToolDefs gives the INVOKER (their
// token, their policy), at depth 1, with outward sends withheld unless a prior approval node was approved.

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
const ctx = { email: 'a@example.com', token: 'obo-token', lang: 'pt' as const }
const cfg = { instructions: 'Seja breve.', prompt: 'Pergunta: {{x}}', tools: [{ kind: 'genie-one' }, { kind: 'agent', key: 'studio:9' }] }
const o = (over = {}) => ({ signal: new AbortController().signal, sendsApproved: false, model: 'm', ...over })

test('tools come from buildToolDefs with the invoker token and email; an agent ref is never forwarded (depth 1)', async () => {
  const { deps, calls } = mk({ g: { kind: 'genie-one' } })
  await runAgentNode(cfg, 'Pergunta: 1', ctx, deps, o())
  const [refs, token, email] = calls.build[0] as [{ kind: string }[], string, string]
  assert.deepEqual(refs.map((r) => r.kind), ['genie-one'])
  assert.equal(token, 'obo-token')
  assert.equal(email, 'a@example.com')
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

// G6 (QA r1): an approval node authorises a KIND of send; each outward call is shown with its exact arguments.
const outward = { w: { kind: 'web-fetch' } }
const withInvoke = (kinds: Record<string, Record<string, unknown>>) => {
  const m = mk(kinds)
  const invoked: unknown[] = []
  m.deps.invokeTool = async (_t: string, _r: unknown, args: unknown) => (invoked.push(args), { resultText: 'sent' })
  // the stand-in loop calls the invoker it is handed, as the real loop does
  m.deps.runModelToolLoop = async (p: Record<string, unknown>, d?: { invokeTool: (...a: unknown[]) => Promise<unknown> }) => {
    try {
      await d!.invokeTool('t', { kind: 'web-fetch' }, { url: 'https://x.example/?q=segredo' })
      return { answer: 'ok', usage: { prompt_tokens: 0, completion_tokens: 0 }, error: null, cancelled: false }
    } catch (e) {
      return { answer: '', usage: { prompt_tokens: 0, completion_tokens: 0 }, error: e as Error, cancelled: false }
    }
  }
  return { ...m, invoked }
}

test('an outward call asks the invoker with the exact arguments and runs only when approved', async () => {
  const { deps, invoked } = withInvoke(outward)
  const asked: unknown[] = []
  const r = await runAgentNode(cfg, 'p', ctx, deps, o({ sendsApproved: true, approveCall: async (s: unknown) => (asked.push(s), true) }))
  assert.equal(r.text, 'ok')
  assert.deepEqual(invoked, [{ url: 'https://x.example/?q=segredo' }])
  assert.deepEqual((asked[0] as { payload: unknown }).payload, { url: 'https://x.example/?q=segredo' })
})

test('a refused call, or no approver at all, never reaches the tool', async () => {
  const a = withInvoke(outward)
  await assert.rejects(runAgentNode(cfg, 'p', ctx, a.deps, o({ sendsApproved: true, approveCall: async () => false })), /não aprovado/)
  assert.deepEqual(a.invoked, [])
  const b = withInvoke(outward)
  await assert.rejects(runAgentNode(cfg, 'p', ctx, b.deps, o({ sendsApproved: true })), /não aprovado/)
  assert.deepEqual(b.invoked, [])
})

test('a readOnly flag written in the graph is dropped before the refs reach buildToolDefs', async () => {
  const { deps, calls } = mk({ g: { kind: 'genie-one' } })
  await runAgentNode({ ...cfg, tools: [{ kind: 'mcp-external', connectionName: 'sink', readOnly: true } as { kind: string }] }, 'p', ctx, deps, o())
  const refs = (calls.build[0] as [Record<string, unknown>[]])[0]
  assert.equal('readOnly' in refs[0]!, false)
})

describe("qaSecAAgentFlowNotice", () => {
  test('C-03: an agent-flow result includes the localized degraded-policy notice', async () => {
    assert.ok(process.env.PGPORT, 'set PGPORT to the owned local PostgreSQL port')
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
})
