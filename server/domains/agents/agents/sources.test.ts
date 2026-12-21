// agents-t5 (design-agents §6.1/§6.2): the seam every agent source plugs into. Studio ships now; Unity and A2A (T9-T11) register the same adapter shape.
//   node --test server/domains/agents/agents/sources.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { agentSourceAllowed, agentToolResultText, createAgentRegistry, errCode, invokeAgentTool, isAgentKey, MAX_AGENT_TOOLS, selectAgentRefs, sourceOfKey, toolChoiceFor } from './sources.ts'
import { setLogWriter } from '../../../log.ts'
import type { AgentSourceAdapter, UserCtx } from './sources.ts'
import type { AgentCard, AgentKey, AgentSource, AgentToolResult } from '../../../../shared/agents.ts'

const ctx: UserCtx = { email: 'a@example.com', groups: [], token: 'obo', isAdmin: false, lang: 'pt' }
const card = (key: AgentKey, name: string, description = ''): AgentCard => ({
  key, source: key.startsWith('studio') ? 'studio' : key.startsWith('a2a') ? 'a2a' : 'unity', subtype: 'studio', name, description, access: 'owner', state: 'ready', streaming: false, runsAs: 'invoker', toolName: 'x', updatedAt: '2026-01-01T00:00:00.000Z',
})
const adapter = (source: AgentSource, cards: AgentCard[], over: Partial<AgentSourceAdapter> = {}): AgentSourceAdapter => ({
  source,
  list: async () => cards,
  resolve: async (_c, key) => cards.find((x) => x.key === key) ?? null,
  invoke: async (_c, key) => ({ text: 'ok', meta: { source, key }, untrusted: true }),
  ...over,
})

function registryWithUnreadableCatalogSwitch(seen: AgentKey[] = []) {
  return createAgentRegistry([adapter('studio', [card('studio:1', 'Private agent')], {
    catalogEnabled: async () => { throw new Error('settings read failed') },
    invoke: async (_ctx, key) => { seen.push(key); return { text: 'ran', meta: { source: 'studio', key }, untrusted: true } },
  })])
}

test('untrusted error code text is not emitted in the catalog switch log', async () => {
  const marker = 'QAR3-CANARY'
  const lines: string[] = []
  const previousWriter = setLogWriter((line) => lines.push(line))
  try {
    assert.equal(errCode(Object.assign(new Error('safe'), { name: marker })), 'Error')
    const unreadable = adapter('studio', [], {
      catalogEnabled: async () => { throw Object.assign(new Error('safe'), { name: marker, code: marker }) },
    })
    assert.equal(await createAgentRegistry([unreadable]).catalogEnabled(ctx), false)
    assert.ok(lines.every((line) => !line.includes(marker)), 'attacker-controlled name/code text must not reach logs')
  } finally {
    setLogWriter(previousWriter)
  }
})

test('isAgentKey accepts the four key shapes and nothing else; sourceOfKey names the source', () => {
  for (const k of ['studio:12', 'a2a:3', 'unity:serving:my-endpoint', 'unity:service:main.default.svc']) assert.equal(isAgentKey(k), true, k)
  for (const k of ['studio:', 'studio:abc', 'studio:-1', 'foo:1', 'unity:x:y', '', 12, null, 'studio:1 ', 'a2a:1.5']) assert.equal(isAgentKey(k), false, String(k))
  assert.equal(sourceOfKey('unity:serving:e'), 'unity')
  assert.equal(sourceOfKey('studio:1'), 'studio')
})

test('the catalog lists every source in parallel, merges by name, sets the unique tool name, and filters by source and text', async () => {
  const reg = createAgentRegistry([adapter('studio', [card('studio:2', 'Zeta', 'relatório semanal'), card('studio:1', 'alfa')]), adapter('a2a', [card('a2a:1', 'Beta')])])
  const all = await reg.list(ctx)
  assert.deepEqual(all.agents.map((a) => a.name), ['alfa', 'Beta', 'Zeta'])
  assert.deepEqual(all.sources.map((s) => [s.source, s.ok]).sort(), [['a2a', true], ['studio', true]])
  assert.equal(new Set(all.agents.map((a) => a.toolName)).size, 3)
  assert.ok(all.agents.every((a) => /^agent_[sau]_/.test(a.toolName)))
  assert.deepEqual((await reg.list(ctx, { source: 'a2a' })).agents.map((a) => a.key), ['a2a:1'])
  assert.deepEqual((await reg.list(ctx, { q: 'SEMANAL' })).agents.map((a) => a.key), ['studio:2'])
})

test('a source that throws or stalls past its budget is reported, the others still answer', async () => {
  const stalled = adapter('a2a', [], { list: () => new Promise(() => {}) })
  const broken = adapter('unity', [], { list: async () => { throw new Error('secret-host.internal exploded') } })
  const reg = createAgentRegistry([adapter('studio', [card('studio:1', 'ok')]), stalled, broken])
  const r = await reg.list(ctx, {}, { budgetMs: 25 })
  assert.deepEqual(r.agents.map((a) => a.key), ['studio:1'])
  const by = Object.fromEntries(r.sources.map((s) => [s.source, s]))
  assert.equal(by.studio!.ok, true)
  assert.deepEqual([by.a2a!.ok, by.a2a!.error], [false, 'timeout'])
  assert.deepEqual([by.unity!.ok, by.unity!.error], [false, 'unavailable'])
  assert.ok(!JSON.stringify(r).includes('secret-host'), 'a thrown message is never sent')
})

test('the org policy: agents:false switches every source off without calling it; agents.<source>:false only that one', async () => {
  let calls = 0
  const counting = (s: AgentSource, k: AgentKey) => adapter(s, [card(k, s)], { list: async () => { calls++; return [card(k, s)] } })
  const reg = createAgentRegistry([counting('studio', 'studio:1'), counting('a2a', 'a2a:1')])
  assert.deepEqual((await reg.list(ctx, {}, { policy: { agents: false } })).agents, [])
  assert.equal(calls, 0)
  assert.deepEqual((await reg.list(ctx, {}, { policy: { 'agents.a2a': false } })).agents.map((a) => a.key), ['studio:1'])
  assert.equal(agentSourceAllowed({}, 'unity'), true)
  assert.equal(agentSourceAllowed({ agents: false }, 'studio'), false)
  assert.equal(agentSourceAllowed({ 'agents.studio': false }, 'a2a'), true)
  assert.equal(agentSourceAllowed({ agents: 'no' as never }, 'studio'), true, 'only an explicit false disables')
})

test('resolve re-checks access in the source: a null, a missing source and a malformed key are all "not offered"', async () => {
  const reg = createAgentRegistry([adapter('studio', [card('studio:1', 'a')])])
  assert.equal((await reg.resolve(ctx, 'studio:1'))?.card.key, 'studio:1')
  assert.equal(await reg.resolve(ctx, 'studio:2'), null)
  assert.equal(await reg.resolve(ctx, 'a2a:1'), null)
  assert.equal(await reg.resolve(ctx, 'nonsense' as AgentKey), null)
  assert.equal(await reg.resolve(ctx, 'studio:1', { agents: false }), null)
})

test('selectAgentRefs: mentioned agents first, then the toggled ones, deduped, at most 8; non-agent refs untouched in place', () => {
  const toggled = Array.from({ length: 9 }, (_, i) => ({ kind: 'agent', key: `studio:${i + 1}` }))
  const refs = [{ kind: 'genie-one' }, ...toggled, { kind: 'mcp-external', connectionName: 'c' }]
  const out = selectAgentRefs(refs, ['studio:9', 'studio:3', 'studio:9', 'bad' as AgentKey])
  const agents = out.filter((r) => r.kind === 'agent').map((r) => r.key)
  assert.equal(MAX_AGENT_TOOLS, 8)
  assert.deepEqual(agents, ['studio:9', 'studio:3', 'studio:1', 'studio:2', 'studio:4', 'studio:5', 'studio:6', 'studio:7'])
  assert.deepEqual(out.filter((r) => r.kind !== 'agent').map((r) => r.kind), ['genie-one', 'mcp-external'])
  // a mention with no toggled ref still adds the ref
  assert.deepEqual(selectAgentRefs([], ['studio:5']), [{ kind: 'agent', key: 'studio:5', mentioned: true }])
  assert.deepEqual(selectAgentRefs(undefined, undefined), [])
})

test('toolChoiceFor: exactly one mention + the catalog flag → tool_choice; otherwise a directive in the user language', () => {
  const offered = [{ key: 'studio:1' as AgentKey, toolName: 'agent_s_1', name: 'Relatório' }]
  assert.deepEqual(toolChoiceFor({ toolChoice: true }, ['studio:1'], offered), { toolChoice: { type: 'function', function: { name: 'agent_s_1' } } })
  const noFlag = toolChoiceFor({}, ['studio:1'], offered, 'pt')
  assert.equal(noFlag.toolChoice, undefined)
  assert.match(noFlag.directive!, /Relatório/)
  assert.match(noFlag.directive!, /agent_s_1/)
  assert.match(toolChoiceFor({}, ['studio:1'], offered, 'en').directive!, /called @Relatório/)
  assert.deepEqual(toolChoiceFor({ toolChoice: true }, ['studio:1', 'studio:2'], offered), {}, 'two mentions: the model decides')
  assert.deepEqual(toolChoiceFor({ toolChoice: true }, ['studio:9'], offered), {}, 'a mention that was not offered (no access) forces nothing')
  assert.deepEqual(toolChoiceFor({ toolChoice: true }, [], offered), {})
})

test('agentToolResultText prefixes the untrusted marker and caps by source (studio 60k, others 20k)', () => {
  const mk = (source: AgentSource, n: number): AgentToolResult => ({ text: 'x'.repeat(n), meta: { source, key: 'studio:1' }, untrusted: true })
  const s = agentToolResultText(mk('studio', 70_000))
  assert.match(s, /^\[/)
  assert.match(s, /untrusted|não confi/i)
  assert.ok(s.length > 60_000 && s.length < 60_400, String(s.length))
  assert.ok(agentToolResultText(mk('a2a', 70_000)).length < 20_400)
  assert.ok(agentToolResultText(mk('unity', 10)).endsWith('x'.repeat(10)))
})

test('catalogEnabled: any source reporting off switches list and resolve off for all; a failed read is off too (fail closed)', async () => {
  const on = adapter('studio', [card('studio:1', 'a')], { catalogEnabled: async () => true })
  const off = adapter('a2a', [card('a2a:1', 'b')], { catalogEnabled: async () => false })
  const broken = adapter('unity', [card('unity:serving:e', 'c')], { catalogEnabled: async () => { throw new Error('db down') } })
  assert.equal(await createAgentRegistry([on, broken]).catalogEnabled(ctx), false)
  const reg = createAgentRegistry([on, off])
  assert.equal(await reg.catalogEnabled(ctx), false)
  assert.deepEqual(await reg.list(ctx), { agents: [], sources: [] })
  assert.equal(await reg.resolve(ctx, 'studio:1'), null)
})

test('an unreadable global kill switch does not expose catalog entries or resolve keys', async () => {
  const reg = registryWithUnreadableCatalogSwitch()
  assert.deepEqual((await reg.list(ctx)).agents, [])
  assert.equal(await reg.resolve(ctx, 'studio:1'), null)
})

test('an unreadable global kill switch prevents invoking a stale key', async () => {
  const seen: AgentKey[] = []
  const reg = registryWithUnreadableCatalogSwitch(seen)
  await assert.rejects(() => invokeAgentTool(reg, 'studio:1', { message: 'run' }, { email: ctx.email, token: ctx.token, lang: 'en', sessionId: null }), /turned off/i)
  assert.deepEqual(seen, [])
})
