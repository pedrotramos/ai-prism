// agents-t5: the `agents` tool group and the `agent` branch of server/domains/chat/tools.ts, the `toolChoice` plumbing of the loop and llm.ts, and the
// loop's agent progress meta. Pure: the registry and the model are injected, there is no database and no gateway.
//   node --test server/domains/agents/agents/agentTools.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'

process.env.DATABRICKS_HOST = 'https://gateway.invalid'
const { buildToolDefs, invokeTool, TOOL_GROUP_KEYS } = await import('../../chat/tools.ts')
const { createAgentRegistry } = await import('./sources.ts')
const { runModelToolLoop } = await import('../../chat/modelToolLoop.ts')
const llm = await import('../../../llm.ts')
import type { AgentCard, AgentKey, AgentToolResult } from '../../../../shared/agents.ts'
import type { AgentSourceAdapter } from './sources.ts'

const card = (n: number, over: Partial<AgentCard> = {}): AgentCard => ({
  key: `studio:${n}`, source: 'studio', subtype: 'studio', name: `Agente ${n}`, description: `faz a coisa ${n}`, access: 'owner', state: 'ready', streaming: false, runsAs: 'invoker', toolName: `agent_s_${n}`, updatedAt: '2026-01-01T00:00:00.000Z', ...over,
})
function registry(cards: AgentCard[], invoke?: AgentSourceAdapter['invoke']) {
  const seen: { ctx: unknown; key: AgentKey; message: string; deadline: number }[] = []
  const adapter: AgentSourceAdapter = {
    source: 'studio',
    list: async () => cards,
    resolve: async (_c, key) => cards.find((c) => c.key === key) ?? null,
    invoke: invoke ?? (async (ctx, key, input, o) => {
      seen.push({ ctx, key, message: input.message, deadline: o.deadline })
      o.onProgress({ step: 'n1', status: 'start' })
      return { text: 'resposta do agente', meta: { source: 'studio', key, version: 3, runId: 9 }, untrusted: true } satisfies AgentToolResult
    }),
  }
  return { reg: createAgentRegistry([adapter]), seen }
}
const refs = (...ns: number[]) => ns.map((n) => ({ kind: 'agent', key: `studio:${n}` }))
const build = (r: Record<string, unknown>[], reg: ReturnType<typeof createAgentRegistry>, o: Record<string, unknown> = {}) =>
  buildToolDefs(r, 'obo-token', 'a@example.com', { includePython: false, agents: reg, agentLang: 'pt', ...o })
const names = (b: { tools: { function: { name: string } }[] }) => b.tools.map((t) => t.function.name)

test("'agents' is a tool group the org policy can switch off", () => {
  assert.ok(TOOL_GROUP_KEYS.includes('agents'))
})

test('an agent ref becomes one function tool named by the card, with a required `message` and a resolver of kind agent', async () => {
  const { reg } = registry([card(1), card(2)])
  const b = await build(refs(1, 2), reg)
  assert.deepEqual(names(b), ['agent_s_1', 'agent_s_2'])
  const t = b.tools[0]!.function as { description: string; parameters: { required: string[]; properties: Record<string, { type: string }> } }
  assert.match(t.description, /Agente 1/)
  assert.deepEqual(t.parameters.required, ['message'])
  assert.equal(t.parameters.properties.message!.type, 'string')
  const r = b.resolvers.get('agent_s_1') as { kind: string; key: string }
  assert.deepEqual([r.kind, r.key], ['agent', 'studio:1'])
})

test('an agent the caller cannot reach (resolve → null) is never offered; a malformed key is ignored', async () => {
  const { reg } = registry([card(1)])
  const b = await build([...refs(1, 7), { kind: 'agent', key: 'junk' }, { kind: 'agent' }], reg)
  assert.deepEqual(names(b), ['agent_s_1'])
})

test('at most 8 agent tools per turn: the first 8 refs win (the turn puts mentioned agents first)', async () => {
  const { reg } = registry(Array.from({ length: 12 }, (_, i) => card(i + 1)))
  const b = await build(refs(...Array.from({ length: 12 }, (_, i) => i + 1)), reg)
  assert.equal(names(b).length, 8)
  assert.equal(names(b)[7], 'agent_s_8')
})

test('the org policy: agents:false or agents.studio:false drops them; a stale ref cannot get around it', async () => {
  const { reg } = registry([card(1)])
  assert.deepEqual(names(await build(refs(1), reg, { toolPolicy: { agents: false } })), [])
  assert.deepEqual(names(await build(refs(1), reg, { toolPolicy: { 'agents.studio': false } })), [])
  assert.deepEqual(names(await build(refs(1), reg, { toolPolicy: { agents: true } })), ['agent_s_1'])
})

test('two agents whose names collide get distinct function names; none exceeds 64 chars', async () => {
  const { reg } = registry([card(1, { toolName: 'agent_s_dup' }), card(2, { toolName: 'agent_s_dup' }), card(3, { toolName: `agent_s_${'z'.repeat(80)}` })])
  const n = names(await build(refs(1, 2, 3), reg))
  assert.equal(new Set(n).size, 3)
  assert.ok(n.every((x) => x.length <= 64))
})

test('invoking the tool runs the source as the INVOKER with the message, a turn deadline and the session; the result is marked untrusted and carries its meta', async () => {
  const { reg, seen } = registry([card(1)])
  const b = await build(refs(1), reg)
  const progress: unknown[] = []
  const out = await invokeTool('obo-token', b.resolvers.get('agent_s_1')!, { message: '  resuma a semana  ' }, { email: 'a@example.com', sessionId: 's-1', lang: 'en', turnStartedAt: Date.now() - 1000, onProgress: (p: unknown) => progress.push(p) } as never)
  assert.equal(seen[0]!.message, 'resuma a semana')
  assert.deepEqual([(seen[0]!.ctx as { email: string; token: string; lang: string }).email, (seen[0]!.ctx as { token: string }).token, (seen[0]!.ctx as { lang: string }).lang], ['a@example.com', 'obo-token', 'en'])
  assert.ok(seen[0]!.deadline > Date.now() && seen[0]!.deadline <= Date.now() + 600_000)
  assert.match(out.resultText, /resposta do agente/)
  assert.match(out.resultText, /untrusted|não confi/i)
  assert.deepEqual(out.chartCandidates, [])
  assert.equal(out.usage, undefined, 'the run is priced on its own studio_agent ledger rows, never added to the turn')
  assert.deepEqual(out.meta, { source: 'studio', key: 'studio:1', version: 3, runId: 9 })
  assert.ok(progress.some((p) => (p as { meta?: { key: string } }).meta?.key === 'studio:1'))
})

test('a missing or non-string message is a tool error, not a call', async () => {
  const { reg, seen } = registry([card(1)])
  const b = await build(refs(1), reg)
  const r = b.resolvers.get('agent_s_1')!
  for (const args of [{}, { message: '' }, { message: 7 }, { message: 'x'.repeat(20_001) }]) {
    await assert.rejects(() => invokeTool('t', r, args as never, { email: 'a@example.com' } as never), /message/i)
  }
  assert.equal(seen.length, 0)
})

test('a source failure surfaces as a tool error without the thrown text', async () => {
  const { reg } = registry([card(1)], async () => { throw Object.assign(new Error('host secret.internal'), { code: 'not_found' }) })
  const b = await build(refs(1), reg)
  await assert.rejects(() => invokeTool('t', b.resolvers.get('agent_s_1')!, { message: 'x' }, { email: 'a@example.com' } as never), (e: Error) => !e.message.includes('secret.internal'))
})

// ---- toolChoice: the catalog flag gates it, only round 1 carries it ----
async function bodyOf(model: string, opts: Record<string, unknown>) {
  const real = globalThis.fetch
  let body: Record<string, unknown> = {}
  globalThis.fetch = async (_u, init) => {
    body = JSON.parse(String(init?.body))
    return new Response('data: [DONE]\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  try {
    for await (const _ of llm.streamChat('tok', model, [{ role: 'user', content: 'hi' }], { tools: [{ type: 'function', function: { name: 'agent_s_1', parameters: { type: 'object' } } }], ...opts }));
  } finally {
    globalThis.fetch = real
  }
  return body
}
const CHOICE = { type: 'function', function: { name: 'agent_s_1' } }

test('llm.ts sends tool_choice only to a model whose catalog entry has the toolChoice flag, and only with tools', async () => {
  const flagged = { id: 'test-tool-choice', label: 't', provider: 'x', vision: false, tools: true, maxOut: 1000, toolChoice: true }
  const plain = { id: 'test-no-tool-choice', label: 't', provider: 'x', vision: false, tools: true, maxOut: 1000 }
  ;(llm.MODELS as unknown[]).push(flagged, plain)
  assert.deepEqual((await bodyOf('test-tool-choice', { toolChoice: CHOICE })).tool_choice, CHOICE)
  assert.equal('tool_choice' in (await bodyOf('test-no-tool-choice', { toolChoice: CHOICE })), false)
  assert.equal('tool_choice' in (await bodyOf('test-tool-choice', {})), false)
  assert.equal('tool_choice' in (await bodyOf('test-tool-choice', { toolChoice: CHOICE, tools: [] })), false)
})

test('the loop passes toolChoice on round 1 only; later rounds are free', async () => {
  const seen: unknown[] = []
  let i = 0
  const streamChat = async function* (_t: string, _m: string, _msgs: unknown[], opts: { toolChoice?: unknown }) {
    seen.push(opts.toolChoice ?? null)
    if (i++ === 0) yield { toolCalls: [{ id: 'c1', type: 'function', function: { name: 'echo', arguments: '{}' } }] }
    else yield { delta: 'ok' }
  }
  await runModelToolLoop({
    req: { token: 't', email: 'a@example.com' }, res: { writableEnded: false }, send: () => {}, model: 'm', temperature: 0.2, reasoningEffort: null,
    apiMessages: [{ role: 'user', content: 'oi' }], toolDefs: [{ type: 'function', function: { name: 'echo' } }], toolResolvers: new Map([['echo', { kind: 'python' }]]),
    sessionId: null, chartState: null, lang: 'pt', toolChoice: CHOICE,
  }, { streamChat, invokeTool: async () => ({ resultText: 'x', chartCandidates: [] }) } as never)
  assert.deepEqual(seen, [CHOICE, null])
})

test('tool_progress and tool_result carry meta.source / meta.key (and the steps) for an agent call', async () => {
  const events: Record<string, unknown>[] = []
  let i = 0
  const streamChat = async function* () {
    if (i++ === 0) yield { toolCalls: [{ id: 'c1', type: 'function', function: { name: 'agent_s_1', arguments: '{"message":"x"}' } }] }
    else yield { delta: 'ok' }
  }
  await runModelToolLoop({
    req: { token: 't', email: 'a@example.com' }, res: { writableEnded: false }, send: (e: Record<string, unknown>) => events.push(e), model: 'm', temperature: 0.2, reasoningEffort: null,
    apiMessages: [{ role: 'user', content: 'oi' }], toolDefs: [{ type: 'function', function: { name: 'agent_s_1' } }], toolResolvers: new Map([['agent_s_1', { kind: 'agent' }]]),
    sessionId: null, chartState: null, lang: 'pt',
  }, {
    streamChat,
    invokeTool: async (_t: string, _r: unknown, _a: unknown, ctx: { onProgress: (p: unknown) => void }) => {
      ctx.onProgress({ elapsedMs: 5, meta: { source: 'studio', key: 'studio:1' }, steps: [{ step: 'n1', status: 'start' }] })
      return { resultText: 'r', chartCandidates: [], meta: { source: 'studio', key: 'studio:1', version: 3, runId: 9 } }
    },
  } as never)
  const progress = events.find((e) => e.type === 'tool_progress')!
  assert.deepEqual([progress.meta, progress.steps], [{ source: 'studio', key: 'studio:1' }, [{ step: 'n1', status: 'start' }]])
  assert.deepEqual((events.find((e) => e.type === 'tool_result')!.meta as { key: string }).key, 'studio:1')
})

test('the chip of an agent call reads @name · what was asked', async () => {
  const { toolCallLabel } = await import('../../chat/toolLabels.ts')
  assert.equal(toolCallLabel({ kind: 'agent', label: 'Relatório' }, { message: 'resuma a semana' }, 'agent_s_1', 'pt'), '@Relatório · resuma a semana')
  assert.equal(toolCallLabel({ kind: 'agent' }, {}, 'agent_s_1', 'en'), '@agent')
})

test('a stale agent ref is refused at call time once agents_catalog_enabled flips off, in the user language, without reaching the source', async () => {
  let on = true
  let invoked = 0
  const base = registry([card(1)], async (_c, key) => { invoked++; return { text: 'x', meta: { source: 'studio', key }, untrusted: true } })
  const adapter = base.reg.adapter('studio')!
  adapter.catalogEnabled = async () => on
  const b = await build(refs(1), base.reg)
  assert.deepEqual(names(b), ['agent_s_1'], 'offered while on')
  on = false // the switch flips after the turn built its tools
  for (const [lang, re] of [['pt', /desativados/], ['en', /turned off/], ['es', /desactivados/]] as const) {
    await assert.rejects(() => invokeTool('t', b.resolvers.get('agent_s_1')!, { message: 'oi' }, { email: 'a@example.com', lang } as never), re, lang)
  }
  assert.equal(invoked, 0)
  assert.deepEqual(names(await build(refs(1), base.reg)), [], 'and not offered to a new turn')
})
