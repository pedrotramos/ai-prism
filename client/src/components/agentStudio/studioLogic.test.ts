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
  parseTourMemory,
  shouldAutoStartStudioTour,
  reapply,
  reapplyWithConflicts,
  reduceRun,
  removeNode,
  setField,
  toggleTool,
  addToolRef,
  removeToolRef,
  toolRefsOfKind,
  toolRefFromResult,
  STUDIO_TOOL_KINDS,
  TARGETED_TOOL_KINDS,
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
  assert.deepEqual(defaultConfig(CATALOG.nodes.llm!.config), { prompt: '' })
  assert.deepEqual(defaultConfig(CATALOG.nodes.agent!.config), { instructions: '', prompt: '', tools: [] })
  assert.deepEqual(defaultConfig(CATALOG.nodes.if!.config), { left: '', op: 'contains' })
  assert.deepEqual(defaultConfig(CATALOG.nodes.output_artifact!.config), { kind: 'deck', title: '', template: '' })
  assert.deepEqual(defaultConfig(CATALOG.nodes.trigger_manual!.config), {})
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
  const v = validateGraph({ nodes: [{ id: 't', type: 'trigger_chat', config: {} }, { id: 'l', type: 'llm', config: {} }, { id: 'x', type: 'merge', config: {} }], edges: [] }, { trigger: 'manual' })
  const { byNode, general } = errorsByNode(v.errors)
  assert.deepEqual(byNode.get('l'), ['config_invalid', 'node_unreachable'])
  assert.deepEqual(byNode.get('x'), ['node_unreachable'])
  assert.deepEqual(general.map((e) => e.code).sort(), ['output_missing', 'trigger_missing'], 'a trigger of the wrong kind for the run is a graph-level error')
  assert.equal(errorsByNode([]).general.length, 0)
})

test('fieldsOf builds the inspector from the JSON Schema: kinds, required, enum, limits', () => {
  const llm = fieldsOf(CATALOG.nodes.llm!.config)
  assert.deepEqual(llm.map((f) => [f.key, f.kind, f.required]), [['prompt', 'textarea', true], ['system', 'textarea', false], ['model', 'text', false], ['temperature', 'number', false]])
  const t = llm.find((f) => f.key === 'temperature')!
  assert.deepEqual([t.min, t.max], [0, 2])
  const iff = fieldsOf(CATALOG.nodes.if!.config)
  assert.deepEqual(iff.map((f) => [f.key, f.kind]), [['left', 'textarea'], ['op', 'enum'], ['right', 'textarea']])
  assert.deepEqual(iff[1]!.options, ['contains', 'not_contains', 'equals', 'not_equals', 'empty', 'not_empty'])
  assert.equal(fieldsOf(CATALOG.nodes.agent!.config).find((f) => f.key === 'tools')?.kind, 'tools')
  assert.deepEqual(fieldsOf(CATALOG.nodes.approval!.config).map((f) => [f.key, f.kind, f.maxLength]), [['message', 'textarea', 500]])
  assert.deepEqual(fieldsOf(CATALOG.nodes.trigger_chat!.config), [])
  assert.equal(fieldsOf(CATALOG.nodes.output_artifact!.config).find((f) => f.key === 'title')?.kind, 'text')
  assert.deepEqual(fieldsOf(CATALOG.nodes.merge!.config)[0]?.options, ['concat', 'first'])
})

test('setField writes a value; an emptied optional field is removed, an emptied required one stays as an empty string; numbers are parsed', () => {
  const llm = fieldsOf(CATALOG.nodes.llm!.config)
  const f = (k: string) => llm.find((x) => x.key === k)!
  assert.deepEqual(setField({ prompt: 'a' }, f('prompt'), 'b'), { prompt: 'b' })
  assert.deepEqual(setField({ prompt: 'a' }, f('prompt'), ''), { prompt: '' })
  assert.deepEqual(setField({ prompt: 'a', system: 's' }, f('system'), ''), { prompt: 'a' })
  assert.deepEqual(setField({ prompt: 'a' }, f('temperature'), '0.5'), { prompt: 'a', temperature: 0.5 })
  assert.deepEqual(setField({ prompt: 'a', temperature: 1 }, f('temperature'), ''), { prompt: 'a' })
  assert.deepEqual(setField({ prompt: 'a' }, f('temperature'), 'abc'), { prompt: 'a' })
})

test('toggleTool adds and removes the ref of a parameterless group, keeps refs it does not know, and never writes an agent ref', () => {
  let cfg: Record<string, unknown> = { tools: [{ kind: 'mcp-external', connectionName: 'x' }] }
  cfg = toggleTool(cfg, 'genie-one', true)
  assert.deepEqual(cfg.tools, [{ kind: 'mcp-external', connectionName: 'x' }, { kind: 'genie-one' }])
  cfg = toggleTool(cfg, 'genie-one', true)
  assert.equal((cfg.tools as unknown[]).length, 2, 'no duplicate')
  cfg = toggleTool(cfg, 'genie-one', false)
  assert.deepEqual(cfg.tools, [{ kind: 'mcp-external', connectionName: 'x' }])
  assert.deepEqual(toggleTool({ tools: [] }, 'agent', true).tools, [])
  assert.equal(isOutwardTool('web-search'), true)
  assert.equal(isOutwardTool('python'), false)
})

test('a group that needs a target (Genie space, Vector Search index, MCP connection, UC function) never gets a bare {kind} ref: it is switched off by clearing its refs', () => {
  const cfg = { tools: [{ kind: 'genie', spaceId: 's1', title: 'Sales' }, { kind: 'genie-one' }] }
  assert.deepEqual(toggleTool(cfg, 'genie', true).tools, cfg.tools, 'switching on adds nothing: the picker adds the targets')
  assert.deepEqual(toggleTool(cfg, 'genie', false).tools, [{ kind: 'genie-one' }])
  assert.deepEqual([...TARGETED_TOOL_KINDS].sort(), ['genie', 'mcp-external', 'uc', 'vector-search'])
  // the Studio offers only what an agent node can run (python, image and web search are not wired into it)
  assert.deepEqual([...STUDIO_TOOL_KINDS].sort(), ['genie', 'genie-one', 'mcp-external', 'uc', 'vector-search'])
})

test('toolRefFromResult keeps what the runtime needs per kind (spaceId, indexName, connectionName, the UC function) and nothing it does not; addToolRef/removeToolRef dedupe by target and cap the count', () => {
  const g = toolRefFromResult('genie', { kind: 'genie', spaceId: 'sp1', title: 'Sales', description: 'd'.repeat(900), extra: 'x' })
  assert.deepEqual(g, { kind: 'genie', spaceId: 'sp1', title: 'Sales', description: 'd'.repeat(400) })
  assert.deepEqual(toolRefFromResult('vector-search', { kind: 'vector-search', indexName: 'c.s.idx', sourceTable: 'c.s.t', noise: 1 }), { kind: 'vector-search', indexName: 'c.s.idx', sourceTable: 'c.s.t' })
  assert.deepEqual(toolRefFromResult('mcp-external', { kind: 'mcp-external', connectionName: 'gh', comment: 'git', displayName: 'GitHub', refused: undefined }), { kind: 'mcp-external', connectionName: 'gh', comment: 'git' })
  const uc = { kind: 'uc', catalog: 'c', schema: 's', name: 'f', fullName: 'c.s.f', comment: 'x', params: [{ name: 'a', jsonSchema: { type: 'string' } }], supported: true }
  assert.deepEqual(toolRefFromResult('uc', uc), { kind: 'uc', catalog: 'c', schema: 's', name: 'f', fullName: 'c.s.f', comment: 'x', params: [{ name: 'a', jsonSchema: { type: 'string' } }] })
  // without the target the result is not a ref
  assert.equal(toolRefFromResult('genie', { kind: 'genie', title: 'no id' }), null)
  assert.equal(toolRefFromResult('vector-search', {}), null)
  assert.equal(toolRefFromResult('mcp-external', { connectionName: 5 }), null)
  assert.equal(toolRefFromResult('uc', { kind: 'uc', fullName: 'c.s.f' }), null, 'a UC ref needs catalog, schema, name and params, like buildToolDefs')
  assert.equal(toolRefFromResult('python', { kind: 'python' }), null)

  let cfg: Record<string, unknown> = {}
  cfg = addToolRef(cfg, g!)
  cfg = addToolRef(cfg, g!)
  assert.equal((cfg.tools as unknown[]).length, 1, 'the same space twice is one ref')
  cfg = addToolRef(cfg, { kind: 'genie', spaceId: 'sp2', title: 'Ops' })
  assert.deepEqual(toolRefsOfKind(cfg, 'genie').map((r) => r.spaceId), ['sp1', 'sp2'])
  cfg = removeToolRef(cfg, { kind: 'genie', spaceId: 'sp1' })
  assert.deepEqual(toolRefsOfKind(cfg, 'genie').map((r) => r.spaceId), ['sp2'])
  assert.deepEqual(addToolRef({ tools: [] }, { kind: 'agent', key: 'studio:1' } as never).tools, [], 'an agent ref is never written')
  let full: Record<string, unknown> = {}
  for (let i = 0; i < 25; i++) full = addToolRef(full, { kind: 'genie', spaceId: `s${i}`, title: 't' })
  assert.equal((full.tools as unknown[]).length, 20, 'at most 20 tools per agent node (MAX_AGENT_TOOLS)')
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

test('reapply puts my changes since the base on top of the draft someone else saved', () => {
  const n = (id: string, prompt = 'p', type = 'llm') => ({ id, type: type as 'llm', config: { prompt }, position: { x: 0, y: 0 } })
  const base: Graph = { nodes: [n('t', '', 'trigger_manual'), n('a'), n('b'), n('o', 't', 'output_reply')], edges: [{ id: 't->a', source: 't', target: 'a' }, { id: 'a->o', source: 'a', target: 'o' }] }
  // mine: edited a, deleted b, added c wired from a
  const mine: Graph = { nodes: [n('t', '', 'trigger_manual'), n('a', 'mine'), n('o', 't', 'output_reply'), n('c')], edges: [...base.edges, { id: 'a->c', source: 'a', target: 'c' }] }
  // theirs: edited b and o, added d wired from o's parent a
  const theirs: Graph = { nodes: [n('t', '', 'trigger_manual'), n('a'), n('b', 'theirs'), n('o', 'theirs', 'output_reply'), n('d')], edges: [...base.edges, { id: 'a->d', source: 'a', target: 'd' }] }
  const out = reapply(base, mine, theirs)
  const byId = Object.fromEntries(out.nodes.map((x) => [x.id, x.config.prompt]))
  assert.deepEqual(byId, { t: '', a: 'mine', o: 'theirs', d: 'p', c: 'p' }, 'mine wins on what I touched, theirs on the rest, b is gone, c and d are both there')
  assert.deepEqual(out.edges.map((e) => e.id).sort(), ['a->c', 'a->d', 'a->o', 't->a'])
  // an edge I removed goes; an edge into a node I removed goes with it
  const cut: Graph = { nodes: mine.nodes, edges: [base.edges[0]!] }
  assert.deepEqual(reapply(base, cut, theirs).edges.map((e) => e.id).sort(), ['a->d', 't->a'])
  // nothing changed on my side: theirs as it is
  assert.deepEqual(reapply(base, base, theirs), theirs)
})

test('QA RED: reapply preserves remote edits to untouched fields of a locally edited node', () => {
  const base: Graph = { nodes: [{ id: 'llm_1', type: 'llm', config: { prompt: 'base prompt', system: 'base system' } }], edges: [] }
  const mine: Graph = { nodes: [{ id: 'llm_1', type: 'llm', config: { prompt: 'my prompt', system: 'base system' } }], edges: [] }
  const theirs: Graph = { nodes: [{ id: 'llm_1', type: 'llm', config: { prompt: 'base prompt', system: 'their system' } }], edges: [] }

  assert.deepEqual(reapply(base, mine, theirs).nodes[0]?.config, { prompt: 'my prompt', system: 'their system' })
})

test('reapplyWithConflicts merges per field: the other side keeps its edits to other keys, the position and the type; a field both changed keeps mine and is LISTED; a remove against an edit stays and is listed', () => {
  const n = (config: Record<string, unknown>, x = 0) => ({ id: 'a', type: 'llm' as const, config, position: { x, y: 0 } })
  const base: Graph = { nodes: [n({ prompt: 'p', system: 's', model: 'm' })], edges: [] }
  const mine: Graph = { nodes: [n({ prompt: 'MINE', system: 's', model: 'm1' })], edges: [] }
  const theirs: Graph = { nodes: [n({ prompt: 'p', system: 'THEIRS', model: 'm2', temperature: 1 }, 50)], edges: [] }
  const r = reapplyWithConflicts(base, mine, theirs)
  assert.deepEqual(r.graph.nodes[0]!.config, { prompt: 'MINE', system: 'THEIRS', model: 'm1', temperature: 1 })
  assert.deepEqual(r.graph.nodes[0]!.position, { x: 50, y: 0 }, 'only they moved it')
  assert.deepEqual(r.conflicts, [{ nodeId: 'a', field: 'model' }], 'only the key both changed differently is reported')
  // a key I deleted that they left alone is gone; a key they deleted that I left alone is gone
  const del = reapplyWithConflicts(base, { nodes: [n({ prompt: 'p', model: 'm' })], edges: [] }, { nodes: [n({ prompt: 'p', system: 's' })], edges: [] })
  assert.deepEqual(del.graph.nodes[0]!.config, { prompt: 'p' })
  assert.deepEqual(del.conflicts, [])
  // I removed a node they edited, they removed a node I edited
  const two = (x: string): Graph => ({ nodes: [{ id: 'a', type: 'llm', config: { prompt: x } }, { id: 'b', type: 'llm', config: { prompt: x } }], edges: [] })
  const rm = reapplyWithConflicts(two('p'), { nodes: [{ id: 'b', type: 'llm', config: { prompt: 'mine' } }], edges: [] }, { nodes: [{ id: 'a', type: 'llm', config: { prompt: 'theirs' } }], edges: [] })
  assert.deepEqual(rm.graph.nodes.map((x) => x.id), ['b'], 'a was removed by me (their edit loses), b was removed by them (my edit stays)')
  assert.deepEqual(rm.conflicts.sort((x, y) => x.nodeId.localeCompare(y.nodeId)), [{ nodeId: 'a', field: '*' }, { nodeId: 'b', field: '*' }])
})

test('reapplyWithConflicts lists a conflicting position and keeps mine', () => {
  const node = (x: number) => ({ id: 'a', type: 'llm' as const, config: { prompt: 'p' }, position: { x, y: 0 } })
  const base: Graph = { nodes: [node(0)], edges: [] }
  const mine: Graph = { nodes: [node(10)], edges: [] }
  const theirs: Graph = { nodes: [node(20)], edges: [] }

  const merged = reapplyWithConflicts(base, mine, theirs)
  assert.deepEqual(merged.graph.nodes[0]?.position, { x: 10, y: 0 })
  assert.deepEqual(merged.conflicts, [{ nodeId: 'a', field: 'position' }])
})

test('the Studio tour starts by itself only while the browser remembers nothing; done and skipped are both remembered; garbage counts as nothing', () => {
  assert.equal(shouldAutoStartStudioTour(parseTourMemory(null)), true)
  assert.equal(shouldAutoStartStudioTour(parseTourMemory('done')), false)
  assert.equal(shouldAutoStartStudioTour(parseTourMemory('skipped')), false)
  assert.equal(shouldAutoStartStudioTour(parseTourMemory('x')), true)
})

test('reduceRun keeps the reason of a failed step (code and message) next to its meters', () => {
  let s = reduceRun(initialRun(), { type: 'run.start', runId: 5 })
  s = reduceRun(s, { type: 'step.start', nodeId: 'llm_1' })
  s = reduceRun(s, { type: 'step.end', nodeId: 'llm_1', ms: 371, activeMs: 371, waitMs: 0, status: 'error', errorCode: 'model_unavailable', message: 'The model is not available.' })
  assert.equal(s.steps[0]!.errorCode, 'model_unavailable')
  assert.equal(s.steps[0]!.message, 'The model is not available.')
  s = reduceRun(s, { type: 'step.start', nodeId: 'b' })
  s = reduceRun(s, { type: 'step.end', nodeId: 'b', ms: 1, activeMs: 1, waitMs: 0, status: 'ok', errorCode: 7, message: {} })
  assert.equal(s.steps[1]!.errorCode, undefined, 'only strings are kept')
})
