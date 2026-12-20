// item 11 / T3: the Studio agent graph — zod schemas, the v1 node catalog, validateGraph, the run caps.
import test from 'node:test'
import assert from 'node:assert/strict'
import { NODE_TYPES, NODE_CATALOG, MAX_NODES, RUN_LIMIT_DEFAULTS, RUN_LIMIT_CAPS, clampRunLimits, validateGraph, outwardSends, isOutwardSend } from './agentGraph.ts'

type N = { id: string; type: string; config?: Record<string, unknown> }
type E = { source: string; target: string; sourceHandle?: string }
const g = (nodes: N[], edges: E[]) => ({ nodes: nodes.map((n) => ({ config: {}, ...n })), edges })
const codes = (r: { errors: { code: string }[] }) => r.errors.map((e) => e.code)

const linear = () =>
  g(
    [{ id: 't', type: 'trigger_manual' }, { id: 'l', type: 'llm', config: { prompt: '{{input}}' } }, { id: 'o', type: 'output_reply', config: { template: '{{l.output}}' } }],
    [{ source: 't', target: 'l' }, { source: 'l', target: 'o' }]
  )

test('the v1 node set is exactly the nine nodes of the design', () => {
  assert.deepEqual([...NODE_TYPES], ['trigger_manual', 'trigger_chat', 'llm', 'agent', 'if', 'merge', 'approval', 'output_reply', 'output_artifact'])
  assert.deepEqual(Object.keys(NODE_CATALOG.nodes).sort(), [...NODE_TYPES].sort())
  assert.equal(typeof NODE_CATALOG.version, 'number')
  for (const t of NODE_TYPES) assert.ok(NODE_CATALOG.nodes[t].category, t)
})

test('run limits: the §2 defaults and caps', () => {
  assert.deepEqual(RUN_LIMIT_DEFAULTS, { maxSteps: 200, nodeTimeoutMs: 120_000, runTimeoutMs: 270_000, concurrency: 4, maxOutputChars: 2_000_000, maxWaitMs: 300_000, maxApprovals: 20 })
  assert.deepEqual(RUN_LIMIT_CAPS, { maxSteps: 1000, nodeTimeoutMs: 600_000, runTimeoutMs: 3_600_000, concurrency: 8, maxOutputChars: 2_000_000, maxWaitMs: 3_600_000, maxApprovals: 100 })
  assert.equal(clampRunLimits({ maxSteps: 5000, concurrency: 99, runTimeoutMs: 1e9 }).maxSteps, 1000)
  assert.equal(clampRunLimits({ concurrency: 99 }).concurrency, 8)
  assert.equal(clampRunLimits({ runTimeoutMs: 1e9 }).runTimeoutMs, 3_600_000)
  assert.deepEqual(clampRunLimits({}), RUN_LIMIT_DEFAULTS)
  assert.equal(clampRunLimits({ maxSteps: -3 }).maxSteps, RUN_LIMIT_DEFAULTS.maxSteps)
  // R18: the wait budget and the approval count clamp like the rest; junk falls back to the default
  assert.equal(clampRunLimits({ maxWaitMs: 1e12 }).maxWaitMs, 3_600_000)
  assert.equal(clampRunLimits({ maxApprovals: 5000 }).maxApprovals, 100)
  assert.equal(clampRunLimits({ maxWaitMs: 'x', maxApprovals: NaN }).maxWaitMs, 300_000)
  assert.equal(clampRunLimits({ maxWaitMs: 'x', maxApprovals: NaN }).maxApprovals, 20)
  assert.equal(clampRunLimits({ maxApprovals: 7 }).maxApprovals, 7)
})

test('a linear graph is valid for the manual trigger', () => {
  assert.deepEqual(validateGraph(linear(), { trigger: 'manual' }), { ok: true, errors: [] })
})

test('the chat trigger needs a trigger_chat node, and the manual one a trigger_manual', () => {
  assert.ok(codes(validateGraph(linear(), { trigger: 'chat' })).includes('trigger_missing'))
  const chat = g([{ id: 't', type: 'trigger_chat' }, { id: 'o', type: 'output_reply', config: { template: '{{input}}' } }], [{ source: 't', target: 'o' }])
  assert.equal(validateGraph(chat, { trigger: 'chat' }).ok, true)
  assert.ok(codes(validateGraph(chat, { trigger: 'manual' })).includes('trigger_missing'))
})

test('exactly one trigger', () => {
  const two = g([{ id: 't', type: 'trigger_manual' }, { id: 't2', type: 'trigger_manual' }, { id: 'o', type: 'output_reply', config: { template: 'x' } }], [{ source: 't', target: 'o' }, { source: 't2', target: 'o' }])
  assert.ok(codes(validateGraph(two, { trigger: 'manual' })).includes('trigger_multiple'))
})

test('structure errors carry a stable code and the node id or path', () => {
  const dup = linear()
  dup.nodes[1]!.id = 't'
  assert.ok(codes(validateGraph(dup, { trigger: 'manual' })).includes('node_duplicate_id'))

  const dangling = linear()
  dangling.edges.push({ source: 'l', target: 'ghost' })
  const r = validateGraph(dangling, { trigger: 'manual' })
  assert.ok(r.errors.some((e) => e.code === 'edge_unknown_node' && e.path.startsWith('edges')))

  const cyc = g([{ id: 't', type: 'trigger_manual' }, { id: 'a', type: 'llm', config: { prompt: 'x' } }, { id: 'b', type: 'llm', config: { prompt: 'x' } }, { id: 'o', type: 'output_reply', config: { template: 'x' } }], [{ source: 't', target: 'a' }, { source: 'a', target: 'b' }, { source: 'b', target: 'a' }, { source: 'b', target: 'o' }])
  assert.ok(codes(validateGraph(cyc, { trigger: 'manual' })).includes('cycle'))

  const orphan = linear()
  orphan.nodes.push({ id: 'z', type: 'llm', config: { prompt: 'x' } })
  assert.ok(validateGraph(orphan, { trigger: 'manual' }).errors.some((e) => e.code === 'node_unreachable' && e.nodeId === 'z'))

  const noOut = g([{ id: 't', type: 'trigger_manual' }, { id: 'l', type: 'llm', config: { prompt: 'x' } }], [{ source: 't', target: 'l' }])
  assert.ok(codes(validateGraph(noOut, { trigger: 'manual' })).includes('output_missing'))

  const unk = linear()
  unk.nodes[1]!.type = 'sql'
  assert.ok(codes(validateGraph(unk, { trigger: 'manual' })).includes('node_type_unknown'))

  assert.deepEqual(codes(validateGraph('nope', { trigger: 'manual' })), ['graph_invalid'])
  assert.deepEqual(codes(validateGraph(null, { trigger: 'manual' })), ['graph_invalid'])
})

test('a graph over MAX_NODES is refused', () => {
  const nodes: N[] = [{ id: 't', type: 'trigger_manual' }]
  const edges: E[] = []
  for (let i = 0; i < MAX_NODES; i++) {
    nodes.push({ id: `n${i}`, type: 'merge' })
    edges.push({ source: i === 0 ? 't' : `n${i - 1}`, target: `n${i}` })
  }
  assert.ok(codes(validateGraph(g(nodes, edges), { trigger: 'manual' })).includes('graph_too_large'))
})

test('node config is validated per type', () => {
  const bad = linear()
  bad.nodes[1]!.config = {}
  assert.ok(validateGraph(bad, { trigger: 'manual' }).errors.some((e) => e.code === 'config_invalid' && e.nodeId === 'l'))
  const art = g([{ id: 't', type: 'trigger_manual' }, { id: 'a', type: 'output_artifact', config: { kind: 'video', title: 'x', template: 'y' } }], [{ source: 't', target: 'a' }])
  assert.ok(validateGraph(art, { trigger: 'manual' }).errors.some((e) => e.code === 'config_invalid' && e.nodeId === 'a'))
})

test('if: only the true and false handles leave an if node', () => {
  const mk = (handle?: string) =>
    g(
      [{ id: 't', type: 'trigger_manual' }, { id: 'i', type: 'if', config: { left: '{{input}}', op: 'contains', right: 'x' } }, { id: 'o', type: 'output_reply', config: { template: 'x' } }],
      [{ source: 't', target: 'i' }, { source: 'i', target: 'o', sourceHandle: handle }]
    )
  assert.equal(validateGraph(mk('true'), { trigger: 'manual' }).ok, true)
  assert.ok(codes(validateGraph(mk(undefined), { trigger: 'manual' })).includes('if_handle_invalid'))
  assert.ok(codes(validateGraph(mk('maybe'), { trigger: 'manual' })).includes('if_handle_invalid'))
})

test('depth 1: an agent node cannot list an agent tool, and lists at most 20 tools', () => {
  const mk = (tools: unknown[]) => g([{ id: 't', type: 'trigger_manual' }, { id: 'a', type: 'agent', config: { instructions: 'i', prompt: '{{input}}', tools } }, { id: 'o', type: 'output_reply', config: { template: '{{a.output}}' } }], [{ source: 't', target: 'a' }, { source: 'a', target: 'o' }])
  assert.equal(validateGraph(mk([{ kind: 'genie-one' }]), { trigger: 'manual' }).ok, true)
  assert.ok(validateGraph(mk([{ kind: 'agent', key: 'studio:1' }]), { trigger: 'manual' }).errors.some((e) => e.code === 'agent_ref_forbidden' && e.nodeId === 'a'))
  assert.ok(codes(validateGraph(mk(Array.from({ length: 21 }, (_, i) => ({ kind: 'mcp-external', connectionName: `c${i}` }))), { trigger: 'manual' })).includes('tools_too_many'))
})

test('outward sends: what an agent node can send out of the workspace is listed for the admin and withheld at run time', () => {
  assert.equal(isOutwardSend({ kind: 'web-fetch' }), true)
  assert.equal(isOutwardSend({ kind: 'a2a' }), true)
  assert.equal(isOutwardSend({ kind: 'agent' }), true)
  assert.equal(isOutwardSend({ kind: 'mcp-external' }), true)
  assert.equal(isOutwardSend({ kind: 'mcp-external', readOnly: true }), false)
  assert.equal(isOutwardSend({ kind: 'genie-one' }), false)
  assert.equal(isOutwardSend({ kind: 'python' }), false)
  const gr = g([{ id: 't', type: 'trigger_chat' }, { id: 'a', type: 'agent', config: { instructions: 'i', prompt: 'p', tools: [{ kind: 'web-fetch' }, { kind: 'genie-one' }] } }, { id: 'o', type: 'output_reply', config: { template: 'x' } }], [{ source: 't', target: 'a' }, { source: 'a', target: 'o' }])
  assert.deepEqual(outwardSends(gr), [{ nodeId: 'a', kind: 'web-fetch', target: null, sends: true }])
})

// security C-12: an oversized tools list is refused by length, before any item is validated
test('a near-1 MiB body with thousands of malformed tools is refused by the cap, with no per-item work', () => {
  const bad = Array.from({ length: 20_000 }, () => ({ kind: 7 })) // 20k malformed refs (each would be a zod issue)
  assert.ok(JSON.stringify(bad).length > 200_000 && JSON.stringify(bad).length < 1024 * 1024)
  let itemReads = 0
  const tools = new Proxy(bad, { get: (t, k, r) => (typeof k === 'string' && /^\d+$/.test(k) ? (itemReads++, Reflect.get(t, k, r)) : Reflect.get(t, k, r)) })
  const graph = g([{ id: 't', type: 'trigger_manual' }, { id: 'a', type: 'agent', config: { instructions: '', prompt: 'x', tools: tools as unknown as unknown[] } }, { id: 'o', type: 'output_reply', config: { template: '{{a.output}}' } }], [{ source: 't', target: 'a' }, { source: 'a', target: 'o' }])
  const r = validateGraph(graph, { trigger: 'manual' })
  assert.equal(r.ok, false)
  assert.deepEqual(r.errors.filter((e) => e.code === 'tools_too_many').length, 1)
  assert.ok(r.errors.length <= 3, `issues: ${r.errors.length}`) // not one issue per malformed item
  assert.equal(itemReads, 0, 'no tool item was read')
  // over the cap by one is refused; exactly at the cap is still accepted
  const at = (n: number) => g([{ id: 't', type: 'trigger_manual' }, { id: 'a', type: 'agent', config: { instructions: '', prompt: 'x', tools: Array.from({ length: n }, () => ({ kind: 'web_search' })) } }, { id: 'o', type: 'output_reply', config: { template: '{{a.output}}' } }], [{ source: 't', target: 'a' }, { source: 'a', target: 'o' }])
  assert.ok(codes(validateGraph(at(21), { trigger: 'manual' })).includes('tools_too_many'))
  assert.ok(!codes(validateGraph(at(20), { trigger: 'manual' })).includes('tools_too_many'))
})

// #414 runs zod in the browser in jitless mode (CSP without unsafe-eval): the capped schema must behave the same there
test('zod 4.6.6 jitless: the agent tools cap still holds', async () => {
  const { z } = await import('zod')
  z.config({ jitless: true })
  const graph = { nodes: [{ id: 'a', type: 'agent', config: { instructions: '', prompt: 'x', tools: Array.from({ length: 21 }, () => ({ kind: 'web_search' })) } }], edges: [] }
  assert.ok(codes(validateGraph(graph, { trigger: 'manual' })).includes('tools_too_many'))
  assert.equal(z.array(z.string()).max(2).safeParse(['a', 'b', 'c']).success, false)
})
