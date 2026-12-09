import { test } from 'node:test'
import assert from 'node:assert/strict'
import { NODE_CATALOG, validateGraph } from '../../../../shared/agentGraph.ts'
import type { Graph } from '../../../../shared/agentGraph.ts'
import {
  addNode,
  classifyApiError,
  connect,
  defaultConfig,
  disconnect,
  errorsByNode,
  fieldsOf,
  initialRun,
  isOutwardTool,
  layoutMissing,
  nextNodeId,
  reduceRun,
  removeNode,
  setField,
  toggleTool,
} from './studioLogic.ts'
import type { NodeCatalog } from './studioLogic.ts'

// the catalog as GET /api/studio-agents/node-catalog sends it (JSON round trip, so a `disabled` or a Zod default behaves as on the wire)
const CATALOG = JSON.parse(JSON.stringify({ version: NODE_CATALOG.version, categories: NODE_CATALOG.categories, pickers: { tools: [{ key: 'web-search', disabled: false }, { key: 'python', disabled: true }, { key: 'agents', disabled: false }] }, settings: {}, nodes: NODE_CATALOG.nodes })) as NodeCatalog
const EMPTY: Graph = { nodes: [], edges: [] }

test('nextNodeId takes the smallest free number of the type and stays a valid node id', () => {
  const g: Graph = { nodes: [{ id: 'llm_1', type: 'llm', config: {} }, { id: 'llm_3', type: 'llm', config: {} }], edges: [] }
  assert.equal(nextNodeId(g, 'llm'), 'llm_2')
  assert.equal(nextNodeId(g, 'if'), 'if_1')
  assert.match(nextNodeId(EMPTY, 'output_artifact'), /^[A-Za-z0-9_-]{1,40}$/)
})

test('defaultConfig fills what the schema requires: empty text, the first enum option, the declared default; optional fields stay absent', () => {
  assert.deepEqual(defaultConfig(CATALOG.nodes.llm.config), { prompt: '' })
  assert.deepEqual(defaultConfig(CATALOG.nodes.agent.config), { instructions: '', prompt: '', tools: [] })
  assert.deepEqual(defaultConfig(CATALOG.nodes.if.config), { left: '', op: 'contains' })
  assert.deepEqual(defaultConfig(CATALOG.nodes.output_artifact.config), { kind: 'deck', title: '', template: '' })
  assert.deepEqual(defaultConfig(CATALOG.nodes.trigger_manual.config), {})
})

test('addNode adds a node with its default config at the given spot, and a second trigger is refused', () => {
  const a = addNode(EMPTY, 'trigger_chat', CATALOG, { x: 10, y: 20 })
  assert.ok(a)
  assert.equal(a.graph.nodes.length, 1)
  assert.deepEqual(a.graph.nodes[0], { id: a.id, type: 'trigger_chat', config: {}, position: { x: 10, y: 20 } })
  assert.equal(addNode(a.graph, 'trigger_manual', CATALOG), null)
  const b = addNode(a.graph, 'llm', CATALOG)
  assert.ok(b && b.graph.nodes.length === 2 && b.id !== a.id)
  assert.equal(addNode(a.graph, 'nope' as never, CATALOG), null)
})

test('connect adds one edge; an edge into a trigger, a self loop, a duplicate and an unknown node are refused; an if edge carries its handle', () => {
  let g: Graph = { nodes: [{ id: 't', type: 'trigger_manual', config: {} }, { id: 'c', type: 'if', config: {} }, { id: 'o', type: 'output_reply', config: {} }], edges: [] }
  const e1 = connect(g, { source: 't', target: 'c' }, CATALOG)
  assert.ok(e1)
  g = e1
  assert.deepEqual(g.edges, [{ id: 't->c', source: 't', target: 'c' }])
  assert.equal(connect(g, { source: 't', target: 'c' }, CATALOG), null)
  assert.equal(connect(g, { source: 'c', target: 'c' }, CATALOG), null)
  assert.equal(connect(g, { source: 'o', target: 't' }, CATALOG), null)
  assert.equal(connect(g, { source: 'c', target: 'zz' }, CATALOG), null)
  assert.equal(connect(g, { source: 'o', target: 'c' }, CATALOG), null, 'an output has no source handle')
  const t = connect(g, { source: 'c', target: 'o', sourceHandle: 'true' }, CATALOG)
  assert.deepEqual(t?.edges.at(-1), { id: 'c:true->o', source: 'c', target: 'o', sourceHandle: 'true' })
  assert.equal(connect(g, { source: 'c', target: 'o' }, CATALOG), null, 'an if edge must name true or false')
  assert.equal(connect(g, { source: 'c', target: 'o', sourceHandle: 'maybe' }, CATALOG), null)
})

test('removeNode takes its edges with it; disconnect removes one edge by id', () => {
  const g: Graph = { nodes: [{ id: 'a', type: 'trigger_manual', config: {} }, { id: 'b', type: 'llm', config: {} }, { id: 'c', type: 'output_reply', config: {} }], edges: [{ id: 'a->b', source: 'a', target: 'b' }, { id: 'b->c', source: 'b', target: 'c' }] }
  const r = removeNode(g, 'b')
  assert.deepEqual(r.nodes.map((n) => n.id), ['a', 'c'])
  assert.deepEqual(r.edges, [])
  assert.deepEqual(disconnect(g, 'a->b').edges.map((e) => e.id), ['b->c'])
  assert.equal(g.nodes.length, 3, 'the input is not mutated')
})

test('layoutMissing places nodes without a position by depth from the trigger, left to right, and keeps the ones that have one', () => {
  const g: Graph = {
    nodes: [{ id: 'a', type: 'trigger_manual', config: {} }, { id: 'b', type: 'llm', config: {}, position: { x: 7, y: 9 } }, { id: 'c', type: 'output_reply', config: {} }, { id: 'd', type: 'output_reply', config: {} }],
    edges: [{ source: 'a', target: 'b' }, { source: 'a', target: 'c' }, { source: 'b', target: 'd' }],
  }
  const l = layoutMissing(g)
  const at = (id: string) => l.nodes.find((n) => n.id === id)!.position!
  assert.deepEqual(at('b'), { x: 7, y: 9 })
  assert.ok(at('a').x < at('c').x)
  assert.ok(at('c').x === at('b').x || at('c').x > at('a').x)
  assert.notDeepEqual(at('a'), at('c'))
  assert.ok(l.nodes.every((n) => Number.isFinite(n.position!.x) && Number.isFinite(n.position!.y)))
})

test('errorsByNode puts an error on its node and keeps the graph-level ones apart, in the server order', () => {
  const v = validateGraph({ nodes: [{ id: 'l', type: 'llm', config: {} }, { id: 'x', type: 'merge', config: {} }], edges: [] }, { trigger: 'manual' })
  const { byNode, general } = errorsByNode(v.errors)
  assert.deepEqual(byNode.get('l'), ['config_invalid', 'node_unreachable'])
  assert.deepEqual(byNode.get('x'), ['node_unreachable'])
  assert.deepEqual(general.map((e) => e.code).sort(), ['output_missing', 'trigger_missing'])
  assert.equal(errorsByNode([]).general.length, 0)
})

test('fieldsOf builds the inspector from the JSON Schema: kinds, required, enum, limits', () => {
  const llm = fieldsOf(CATALOG.nodes.llm.config)
  assert.deepEqual(llm.map((f) => [f.key, f.kind, f.required]), [['prompt', 'textarea', true], ['system', 'textarea', false], ['model', 'text', false], ['temperature', 'number', false]])
  const t = llm.find((f) => f.key === 'temperature')!
  assert.deepEqual([t.min, t.max], [0, 2])
  const iff = fieldsOf(CATALOG.nodes.if.config)
  assert.deepEqual(iff.map((f) => [f.key, f.kind]), [['left', 'textarea'], ['op', 'enum'], ['right', 'textarea']])
  assert.deepEqual(iff[1]!.options, ['contains', 'not_contains', 'equals', 'not_equals', 'empty', 'not_empty'])
  assert.equal(fieldsOf(CATALOG.nodes.agent.config).find((f) => f.key === 'tools')?.kind, 'tools')
  assert.deepEqual(fieldsOf(CATALOG.nodes.approval.config).map((f) => [f.key, f.kind, f.maxLength]), [['message', 'textarea', 500]])
  assert.deepEqual(fieldsOf(CATALOG.nodes.trigger_chat.config), [])
  assert.equal(fieldsOf(CATALOG.nodes.output_artifact.config).find((f) => f.key === 'title')?.kind, 'text')
  assert.deepEqual(fieldsOf(CATALOG.nodes.merge.config)[0]?.options, ['concat', 'first'])
})

test('setField writes a value; an emptied optional field is removed, an emptied required one stays as an empty string; numbers are parsed', () => {
  const llm = fieldsOf(CATALOG.nodes.llm.config)
  const f = (k: string) => llm.find((x) => x.key === k)!
  assert.deepEqual(setField({ prompt: 'a' }, f('prompt'), 'b'), { prompt: 'b' })
  assert.deepEqual(setField({ prompt: 'a' }, f('prompt'), ''), { prompt: '' })
  assert.deepEqual(setField({ prompt: 'a', system: 's' }, f('system'), ''), { prompt: 'a' })
  assert.deepEqual(setField({ prompt: 'a' }, f('temperature'), '0.5'), { prompt: 'a', temperature: 0.5 })
  assert.deepEqual(setField({ prompt: 'a', temperature: 1 }, f('temperature'), ''), { prompt: 'a' })
  assert.deepEqual(setField({ prompt: 'a' }, f('temperature'), 'abc'), { prompt: 'a' })
})

test('toggleTool adds and removes a {kind} ref, keeps refs it does not know, and never writes an agent ref', () => {
  let cfg: Record<string, unknown> = { tools: [{ kind: 'mcp', connectionName: 'x' }] }
  cfg = toggleTool(cfg, 'web-search', true)
  assert.deepEqual(cfg.tools, [{ kind: 'mcp', connectionName: 'x' }, { kind: 'web-search' }])
  cfg = toggleTool(cfg, 'web-search', true)
  assert.equal((cfg.tools as unknown[]).length, 2, 'no duplicate')
  cfg = toggleTool(cfg, 'web-search', false)
  assert.deepEqual(cfg.tools, [{ kind: 'mcp', connectionName: 'x' }])
  assert.deepEqual(toggleTool({ tools: [] }, 'agent', true).tools, [])
  assert.equal(isOutwardTool('web-search'), true)
  assert.equal(isOutwardTool('python'), false)
})

test('reduceRun follows the SSE events: steps in order with their meters, an approval request, the output and the end', () => {
  let s = initialRun()
  assert.equal(s.status, 'idle')
  s = reduceRun(s, { type: 'run.start', runId: 5 })
  assert.deepEqual([s.status, s.runId], ['running', 5])
  s = reduceRun(s, { type: 'step.start', nodeId: 'a' })
  s = reduceRun(s, { type: 'step.end', nodeId: 'a', ms: 40, activeMs: 40, waitMs: 0, status: 'ok' })
  s = reduceRun(s, { type: 'step.start', nodeId: 'b' })
  assert.deepEqual(s.steps.map((x) => [x.nodeId, x.status]), [['a', 'ok'], ['b', 'running']])
  assert.deepEqual([s.steps[0]!.ms, s.steps[0]!.activeMs, s.steps[0]!.waitMs], [40, 40, 0])
  s = reduceRun(s, { type: 'awaiting_approval', stepId: 'b', sends: [{ nodeId: 'b', kind: 'web-search', target: null, sends: true, payload: { q: 1 } }], waitLeftMs: 250000 })
  assert.equal(s.status, 'awaiting_approval')
  assert.equal(s.approval?.stepId, 'b')
  assert.equal(s.steps.find((x) => x.nodeId === 'b')?.status, 'awaiting')
  s = reduceRun(s, { type: 'approval.sent' })
  assert.equal(s.approval, null)
  assert.equal(s.status, 'running')
  s = reduceRun(s, { type: 'step.end', nodeId: 'b', ms: 900, activeMs: 100, waitMs: 800, status: 'ok' })
  s = reduceRun(s, { type: 'token', text: 'hello' })
  s = reduceRun(s, { type: 'run.end', status: 'succeeded', output: 'hello', costUsd: 0.01, timing: { wallMs: 1000, activeMs: 200, waitMs: 800, approvals: 1 } })
  assert.deepEqual([s.status, s.output, s.costUsd], ['succeeded', 'hello', 0.01])
  assert.equal(s.timing?.waitMs, 800)
  assert.equal(s.approval, null)
})

test('reduceRun: a failed run keeps its error code and message, a still-running step is closed, and an unknown event changes nothing', () => {
  let s = reduceRun(initialRun(), { type: 'run.start', runId: 1 })
  s = reduceRun(s, { type: 'step.start', nodeId: 'a' })
  s = reduceRun(s, { type: 'run.end', status: 'failed', output: '', costUsd: null, errorCode: 'node_timeout', message: 'Too slow' })
  assert.deepEqual([s.status, s.errorCode, s.message], ['failed', 'node_timeout', 'Too slow'])
  assert.notEqual(s.steps[0]!.status, 'running')
  assert.equal(reduceRun(s, { type: 'whatever' }), s)
  const c = reduceRun(reduceRun(initialRun(), { type: 'run.start', runId: 2 }), { type: 'run.end', status: 'cancelled', output: '', costUsd: null })
  assert.equal(c.status, 'cancelled')
})

test('classifyApiError: 409 is a conflict to reload and reapply, 422 carries the graph errors, 404 is gone, the rest is generic', () => {
  assert.deepEqual(classifyApiError({ status: 409, code: 'version_conflict' }), { kind: 'conflict' })
  assert.deepEqual(classifyApiError({ status: 409, code: 'conflict' }), { kind: 'conflict' })
  assert.deepEqual(classifyApiError({ status: 409, code: 'agents_limit' }), { kind: 'limit' })
  assert.deepEqual(classifyApiError({ status: 409, code: 'not_published' }), { kind: 'not_published' })
  assert.deepEqual(classifyApiError({ status: 422, code: 'invalid_graph', errors: [{ code: 'cycle', path: 'edges' }] }), { kind: 'invalid', errors: [{ code: 'cycle', path: 'edges' }] })
  assert.deepEqual(classifyApiError({ status: 404, code: 'not_found' }), { kind: 'gone' })
  assert.deepEqual(classifyApiError({ status: 404, code: 'agents_disabled' }), { kind: 'disabled' })
  assert.deepEqual(classifyApiError({ status: 429, code: 'too_many_runs' }), { kind: 'busy' })
  assert.deepEqual(classifyApiError({ status: 500, code: 'internal_error' }), { kind: 'other' })
  assert.deepEqual(classifyApiError(new Error('x')), { kind: 'other' })
})
