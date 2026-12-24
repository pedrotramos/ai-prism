import type { Graph, GraphEdge, GraphError, GraphNode, NodeType } from '../../../../shared/agentGraph.ts'

// The pure side of the Agent Studio: edits of the graph (add, connect, remove, lay out), the inspector built from the node catalog's JSON Schema,
// the reducer of a run's SSE events, and the mapping of an API failure to what the screen says. No React, no network: studioLogic.test.ts runs
// it under node. Types only come from shared/agentGraph.ts (the zod schemas stay out of the browser; the server validates, POST /validate).

export type { Graph, GraphEdge, GraphError, GraphNode, NodeType }

export interface JsonSchema {
  type?: string
  properties?: Record<string, JsonSchema>
  required?: string[]
  enum?: unknown[]
  default?: unknown
  minLength?: number
  maxLength?: number
  minimum?: number
  maximum?: number
  items?: JsonSchema
}
export interface CatalogNode {
  category: string
  labelKey: string
  inputs: number
  outputs: string[]
  config: JsonSchema
  /** the org policy turned the tools of this node off */
  disabled?: boolean
}
export interface NodeCatalog {
  version: number
  categories: string[]
  pickers: { tools: { key: string; disabled: boolean }[] }
  settings: Record<string, unknown>
  nodes: Record<string, CatalogNode>
}

// ---- graph edits -------------------------------------------------------------------------------------------------------------------

const COL = 260
const ROW = 140

/** `<type>_<n>` with the smallest free n: a valid node id (letters, digits, _ and -, at most 40). */
export function nextNodeId(graph: Graph, type: string): string {
  const used = new Set(graph.nodes.map((n) => n.id))
  for (let n = 1; ; n++) {
    const id = `${type}_${n}`.slice(0, 40)
    if (!used.has(id)) return id
  }
}

/** What a new node of this schema starts with: the declared default, else the first enum option, else an empty value, for the REQUIRED fields only. */
export function defaultConfig(schema: JsonSchema): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  const props = schema.properties ?? {}
  for (const key of schema.required ?? []) {
    const p = props[key]
    if (!p) continue
    if (p.default !== undefined) out[key] = JSON.parse(JSON.stringify(p.default))
    else if (Array.isArray(p.enum) && p.enum.length) out[key] = p.enum[0]
    else if (p.type === 'array') out[key] = []
    else if (p.type === 'number' || p.type === 'integer') out[key] = p.minimum ?? 0
    else if (p.type === 'boolean') out[key] = false
    else out[key] = ''
  }
  return out
}

/** The graph with one more node of `type`, and its id; null for a type the catalog lacks or a second trigger (a graph has exactly one). */
export function addNode(graph: Graph, type: string, catalog: NodeCatalog, at?: { x: number; y: number }): { graph: Graph; id: string } | null {
  const def = catalog.nodes[type]
  if (!def) return null
  if (def.category === 'trigger' && graph.nodes.some((n) => catalog.nodes[n.type]?.category === 'trigger')) return null
  const i = graph.nodes.length
  const id = nextNodeId(graph, type)
  const node: GraphNode = { id, type: type as NodeType, config: defaultConfig(def.config), position: at ?? { x: 40 + (i % 4) * COL, y: 40 + Math.floor(i / 4) * ROW } }
  return { graph: { ...graph, nodes: [...graph.nodes, node] }, id }
}

export function removeNode(graph: Graph, id: string): Graph {
  return { nodes: graph.nodes.filter((n) => n.id !== id), edges: graph.edges.filter((e) => e.source !== id && e.target !== id) }
}

export const edgeId = (e: { source: string; target: string; sourceHandle?: string | null }) => `${e.source}${e.sourceHandle ? ':' + e.sourceHandle : ''}->${e.target}`

export function disconnect(graph: Graph, id: string): Graph {
  return { ...graph, edges: graph.edges.filter((e) => (e.id ?? edgeId(e)) !== id) }
}

const reaches = (graph: Graph, from: string, to: string): boolean => {
  const seen = new Set<string>([from])
  const stack = [from]
  while (stack.length) {
    const n = stack.pop()!
    if (n === to) return true
    for (const e of graph.edges) if (e.source === n && !seen.has(e.target)) (seen.add(e.target), stack.push(e.target))
  }
  return false
}

/**
 * The graph with one more edge, or null when the edge is not allowed: unknown or same node, an edge into a trigger, out of an output, an `if` edge
 * that does not name its true or false handle, a duplicate, or one that would close a cycle. The server checks the same rules; this keeps the canvas honest.
 */
export function connect(graph: Graph, c: { source: string; target: string; sourceHandle?: string | null }, catalog: NodeCatalog): Graph | null {
  const from = graph.nodes.find((n) => n.id === c.source)
  const to = graph.nodes.find((n) => n.id === c.target)
  if (!from || !to || from.id === to.id) return null
  const fromDef = catalog.nodes[from.type]
  const toDef = catalog.nodes[to.type]
  if (!fromDef || !toDef || toDef.inputs === 0 || fromDef.outputs.length === 0) return null
  const branching = fromDef.outputs.length > 1
  if (branching && (!c.sourceHandle || !fromDef.outputs.includes(c.sourceHandle))) return null
  const edge: GraphEdge = { id: edgeId({ source: c.source, target: c.target, sourceHandle: branching ? c.sourceHandle : null }), source: c.source, target: c.target, ...(branching ? { sourceHandle: c.sourceHandle! } : {}) }
  if (graph.edges.some((e) => (e.id ?? edgeId(e)) === edge.id)) return null
  if (reaches(graph, c.target, c.source)) return null
  return { ...graph, edges: [...graph.edges, edge] }
}

/** Gives every node without a position one: by depth from the roots (left to right), the nodes of a depth stacked in node order. The others stay. */
export function layoutMissing(graph: Graph): Graph {
  if (graph.nodes.every((n) => n.position)) return graph
  const depth = new Map<string, number>(graph.nodes.map((n) => [n.id, 0]))
  for (let pass = 0; pass < graph.nodes.length; pass++) {
    let moved = false
    for (const e of graph.edges) {
      if (!depth.has(e.source) || !depth.has(e.target)) continue
      const d = depth.get(e.source)! + 1
      if (d > depth.get(e.target)! && d < graph.nodes.length) (depth.set(e.target, d), (moved = true))
    }
    if (!moved) break
  }
  const rows = new Map<number, number>()
  return {
    ...graph,
    nodes: graph.nodes.map((n) => {
      if (n.position) return n
      const d = depth.get(n.id) ?? 0
      const row = rows.get(d) ?? 0
      rows.set(d, row + 1)
      return { ...n, position: { x: 40 + d * COL, y: 40 + row * ROW } }
    }),
  }
}

/** Server graph errors: the ones that name a node (shown on it), and the rest (shown in the banner). Codes are kept in server order, once per node. */
export function errorsByNode(errors: GraphError[]): { byNode: Map<string, string[]>; general: GraphError[] } {
  const byNode = new Map<string, string[]>()
  const general: GraphError[] = []
  for (const e of errors) {
    if (!e.nodeId) {
      general.push(e)
      continue
    }
    const list = byNode.get(e.nodeId) ?? []
    if (!list.includes(e.code)) list.push(e.code)
    byNode.set(e.nodeId, list)
  }
  return { byNode, general }
}

// ---- the inspector, from the JSON Schema -------------------------------------------------------------------------------------------

export interface Field {
  key: string
  kind: 'text' | 'textarea' | 'number' | 'enum' | 'tools'
  required: boolean
  options?: string[]
  min?: number
  max?: number
  minLength?: number
  maxLength?: number
}

const LONG_TEXT = 500 // a string that may be this long is a text area, a short one a single line

export function fieldsOf(schema: JsonSchema): Field[] {
  const out: Field[] = []
  const required = new Set(schema.required ?? [])
  for (const [key, p] of Object.entries(schema.properties ?? {})) {
    const base = { key, required: required.has(key) }
    if (Array.isArray(p.enum)) out.push({ ...base, kind: 'enum', options: p.enum.map(String) })
    else if (p.type === 'string') out.push({ ...base, kind: (p.maxLength ?? 0) >= LONG_TEXT ? 'textarea' : 'text', ...(p.minLength !== undefined ? { minLength: p.minLength } : {}), ...(p.maxLength !== undefined ? { maxLength: p.maxLength } : {}) })
    else if (p.type === 'number' || p.type === 'integer') out.push({ ...base, kind: 'number', ...(p.minimum !== undefined ? { min: p.minimum } : {}), ...(p.maximum !== undefined ? { max: p.maximum } : {}) })
    else if (p.type === 'array' && key === 'tools') out.push({ ...base, kind: 'tools' })
  }
  return out
}

/** A new config with one field written. An emptied OPTIONAL field leaves the config; an emptied required one stays as ''; a number that does not parse is ignored. */
export function setField(config: Record<string, unknown>, field: Field, raw: string): Record<string, unknown> {
  const next = { ...config }
  if (field.kind === 'number') {
    if (raw.trim() === '') delete next[field.key]
    else if (Number.isFinite(Number(raw))) next[field.key] = Number(raw)
    return next
  }
  if (raw === '' && !field.required) delete next[field.key]
  else next[field.key] = raw
  return next
}

const OUTWARD = new Set(['web-search', 'web-fetch', 'a2a', 'agent', 'mcp-external'])
/** The tool groups whose use leaves the workspace: the run asks for an approval before they send. */
export const isOutwardTool = (kind: string): boolean => OUTWARD.has(kind)

/**
 * The groups an agent node can actually run: buildToolDefs gets the node's refs and nothing else (no web search, no Python, no image generation, no memory
 * are switched on for it), so the Studio offers only these. Groups the catalog lists beyond them would be a checkbox that does nothing.
 */
export const STUDIO_TOOL_KINDS: readonly string[] = Object.freeze(['genie-one', 'genie', 'vector-search', 'uc', 'mcp-external'])
/** Groups whose ref needs a target (server/domains/chat/tools.ts: spaceId, indexName, connectionName, the UC function): a bare `{kind}` is skipped at run time. */
export const TARGETED_TOOL_KINDS: readonly string[] = Object.freeze(['genie', 'vector-search', 'mcp-external', 'uc'])

/** Where the caller's own targets of a group are listed (the routes ToolsPicker uses: they run with the caller's token, nothing new). */
export const TOOL_TARGET_ENDPOINT: Record<string, string> = {
  genie: '/api/tools/genie/search',
  'vector-search': '/api/tools/vector-search/search',
  'mcp-external': '/api/tools/mcp/external/search',
  uc: '/api/tools/search',
}

export interface ToolRef {
  kind: string
  [k: string]: unknown
}
const str = (v: unknown, max: number): string => (typeof v === 'string' ? v.slice(0, max) : '')
const isStr = (v: unknown): v is string => typeof v === 'string' && v.length > 0

/** The ref a search result becomes: only the fields buildToolDefs reads. null when the result lacks its target. */
export function toolRefFromResult(kind: string, r: Record<string, unknown>): ToolRef | null {
  if (!r || typeof r !== 'object') return null
  if (kind === 'genie') return isStr(r.spaceId) ? { kind, spaceId: r.spaceId, title: str(r.title, 200), description: str(r.description, 400) } : null
  if (kind === 'vector-search') return isStr(r.indexName) ? { kind, indexName: r.indexName, ...(isStr(r.sourceTable) ? { sourceTable: r.sourceTable } : {}) } : null
  if (kind === 'mcp-external') return isStr(r.connectionName) ? { kind, connectionName: r.connectionName, ...(isStr(r.comment) ? { comment: str(r.comment, 400) } : {}) } : null
  if (kind === 'uc') {
    if (!isStr(r.catalog) || !isStr(r.schema) || !isStr(r.name) || !Array.isArray(r.params)) return null
    return { kind, catalog: r.catalog, schema: r.schema, name: r.name, fullName: str(r.fullName, 400) || `${r.catalog}.${r.schema}.${r.name}`, ...(isStr(r.comment) ? { comment: str(r.comment, 1000) } : {}), params: r.params }
  }
  return null
}

/** The identity of a targeted ref: what makes two refs the same tool. */
export function toolRefId(r: { kind?: unknown; [k: string]: unknown }): string | null {
  const v = r.kind === 'genie' ? r.spaceId : r.kind === 'vector-search' ? r.indexName : r.kind === 'mcp-external' ? r.connectionName : r.kind === 'uc' ? r.fullName : r.kind === 'genie-one' ? 'one' : null
  return typeof v === 'string' && v ? `${String(r.kind)}:${v}` : null
}

const toolsOf = (config: Record<string, unknown>): ToolRef[] => (Array.isArray(config.tools) ? (config.tools as ToolRef[]) : [])
export const toolRefsOfKind = (config: Record<string, unknown>, kind: string): ToolRef[] => toolsOf(config).filter((t) => t?.kind === kind)
const MAX_TOOLS = 20 // MAX_AGENT_TOOLS in shared/agentGraph.ts

/** Adds one targeted ref (no duplicates, never an `agent` ref, at most 20 tools). */
export function addToolRef(config: Record<string, unknown>, ref: ToolRef): Record<string, unknown> {
  const tools = toolsOf(config)
  const id = toolRefId(ref)
  if (!ref || ref.kind === 'agent' || !id || tools.some((t) => toolRefId(t) === id) || tools.length >= MAX_TOOLS) return { ...config, tools }
  return { ...config, tools: [...tools, ref] }
}
export function removeToolRef(config: Record<string, unknown>, ref: { kind: string; [k: string]: unknown }): Record<string, unknown> {
  const id = toolRefId(ref)
  return { ...config, tools: toolsOf(config).filter((t) => toolRefId(t) !== id) }
}

/**
 * Switches a group on or off. A parameterless group (Genie One) is one `{kind}` ref. A group that needs a target is never written bare: switching it on
 * adds nothing (the picker adds the targets), switching it off removes all of its refs. Refs of kinds it does not know are kept; an `agent` ref is never written.
 */
export function toggleTool(config: Record<string, unknown>, kind: string, on: boolean): Record<string, unknown> {
  const tools = toolsOf(config)
  if (kind === 'agent' || kind === 'agents') return { ...config, tools: tools.filter((t) => t?.kind !== 'agent') }
  if (TARGETED_TOOL_KINDS.includes(kind)) return { ...config, tools: on ? tools : tools.filter((t) => t?.kind !== kind) }
  const rest = tools.filter((t) => t?.kind !== kind)
  const has = rest.length !== tools.length
  return { ...config, tools: on ? (has ? tools : [...tools, { kind }]) : rest }
}

// ---- a run, from its SSE events ------------------------------------------------------------------------------------------------------

export type StepView = { nodeId: string; status: 'running' | 'awaiting' | 'ok' | 'skipped' | 'error' | 'rejected' | 'stopped'; ms?: number; activeMs?: number; waitMs?: number; errorCode?: string; message?: string }
export interface ApprovalView {
  stepId: string
  sends: { nodeId: string; kind: string; target: string | null; sends: true; payload?: unknown }[]
  waitLeftMs: number
}
export interface RunTiming {
  wallMs: number
  activeMs: number
  waitMs: number
  approvals: number
}
export interface RunState {
  status: 'idle' | 'running' | 'awaiting_approval' | 'succeeded' | 'failed' | 'cancelled'
  runId: number | null
  steps: StepView[]
  approval: ApprovalView | null
  output: string
  costUsd: number | null
  timing: RunTiming | null
  errorCode?: string
  message?: string
  truncated?: boolean
}
export const initialRun = (): RunState => ({ status: 'idle', runId: null, steps: [], approval: null, output: '', costUsd: null, timing: null })

type Ev = { type: string; [k: string]: unknown }
const patchStep = (steps: StepView[], nodeId: string, patch: Partial<StepView>): StepView[] => {
  const i = steps.findIndex((s) => s.nodeId === nodeId)
  return i < 0 ? [...steps, { nodeId, status: 'running', ...patch }] : steps.map((s, j) => (j === i ? { ...s, ...patch } : s))
}

export function reduceRun(s: RunState, e: Ev): RunState {
  switch (e.type) {
    case 'reset':
      return initialRun()
    case 'run.start':
      return { ...initialRun(), status: 'running', runId: typeof e.runId === 'number' ? e.runId : null }
    case 'step.start':
      return typeof e.nodeId === 'string' ? { ...s, steps: patchStep(s.steps, e.nodeId, { status: 'running' }) } : s
    case 'step.end':
      return typeof e.nodeId === 'string'
        ? { ...s, steps: patchStep(s.steps, e.nodeId, { status: e.status as StepView['status'], ms: Number(e.ms) || 0, activeMs: Number(e.activeMs) || 0, waitMs: Number(e.waitMs) || 0, ...(typeof e.errorCode === 'string' ? { errorCode: e.errorCode } : {}), ...(typeof e.message === 'string' ? { message: e.message } : {}) }) }
        : s
    case 'awaiting_approval': {
      if (typeof e.stepId !== 'string') return s
      const id = e.stepId
      const target = s.steps.some((x) => x.nodeId === id) ? id : [...s.steps].reverse().find((x) => x.status === 'running')?.nodeId
      return {
        ...s,
        status: 'awaiting_approval',
        steps: target ? patchStep(s.steps, target, { status: 'awaiting' }) : s.steps,
        approval: { stepId: id, sends: Array.isArray(e.sends) ? (e.sends as ApprovalView['sends']) : [], waitLeftMs: Number(e.waitLeftMs) || 0 },
      }
    }
    case 'approval.sent':
      return { ...s, status: s.status === 'awaiting_approval' ? 'running' : s.status, approval: null, steps: s.steps.map((x) => (x.status === 'awaiting' ? { ...x, status: 'running' } : x)) }
    case 'token':
      return typeof e.text === 'string' ? { ...s, output: s.output + e.text } : s
    case 'run.end': {
      const status = e.status === 'succeeded' || e.status === 'cancelled' ? e.status : 'failed'
      return {
        ...s,
        status,
        approval: null,
        output: typeof e.output === 'string' ? e.output : s.output,
        costUsd: typeof e.costUsd === 'number' ? e.costUsd : null,
        timing: (e.timing as RunTiming | undefined) ?? s.timing,
        truncated: !!e.truncated,
        ...(typeof e.errorCode === 'string' ? { errorCode: e.errorCode } : {}),
        ...(typeof e.message === 'string' ? { message: e.message } : {}),
        steps: s.steps.map((x) => (x.status === 'running' || x.status === 'awaiting' ? { ...x, status: status === 'failed' ? 'error' : 'stopped' } : x)),
      }
    }
    default:
      return s
  }
}

// ---- API failures --------------------------------------------------------------------------------------------------------------------

export type ApiProblem =
  | { kind: 'conflict' }
  | { kind: 'invalid'; errors: GraphError[] }
  | { kind: 'limit' | 'not_published' | 'gone' | 'disabled' | 'busy' | 'forbidden' | 'other' }

/** What a failed Studio call means for the screen. 409 is a conflict only for the two revision codes: the Studio then offers "reload and reapply". */
export function classifyApiError(err: unknown): ApiProblem {
  const e = (err && typeof err === 'object' ? err : {}) as { status?: unknown; code?: unknown; errors?: unknown }
  const status = typeof e.status === 'number' ? e.status : 0
  const code = typeof e.code === 'string' ? e.code : ''
  if (status === 409) return code === 'version_conflict' || code === 'conflict' ? { kind: 'conflict' } : code === 'agents_limit' ? { kind: 'limit' } : code === 'not_published' ? { kind: 'not_published' } : { kind: 'other' }
  if (status === 422 && code === 'invalid_graph') return { kind: 'invalid', errors: Array.isArray(e.errors) ? (e.errors as GraphError[]) : [] }
  if (status === 404) return { kind: code === 'agents_disabled' ? 'disabled' : 'gone' }
  if (status === 429) return { kind: 'busy' }
  if (status === 403) return { kind: 'forbidden' }
  return { kind: 'other' }
}

// ---- small helpers -------------------------------------------------------------------------------------------------------------------

/** 850 ms, 12.4 s, 2 min 5 s */
export function formatMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '0 ms'
  if (ms < 1000) return `${Math.round(ms)} ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`
  return `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s`
}

/** Two graphs are the same draft (key order and the canvas position of a node that was only selected do not count; positions do). */
export const sameGraph = (a: Graph, b: Graph): boolean => JSON.stringify(a) === JSON.stringify(b)

export interface MergeConflict {
  nodeId: string
  /** the config key (or `type`, `position`) both sides changed to different values; `*` is a node one side removed and the other edited */
  field: string
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)

/** One field of a three-way merge: the side that changed it wins; when both changed it differently, mine is kept and the field is reported. */
function pick<T>(base: T, mine: T, theirs: T): { value: T; conflict: boolean } {
  if (same(mine, base)) return { value: theirs, conflict: false }
  if (same(theirs, base) || same(mine, theirs)) return { value: mine, conflict: false }
  return { value: mine, conflict: true }
}

function mergeNode(base: GraphNode, mine: GraphNode, theirs: GraphNode, conflicts: MergeConflict[]): GraphNode {
  const id = mine.id
  const type = pick(base.type, mine.type, theirs.type)
  if (type.conflict) conflicts.push({ nodeId: id, field: 'type' })
  const pos = pick(base.position ?? null, mine.position ?? null, theirs.position ?? null)
  // both sides moved it to different places: mine is kept and the move is listed like any other field both changed
  if (pos.conflict) conflicts.push({ nodeId: id, field: 'position' })
  const config: Record<string, unknown> = {}
  const keys = new Set([...Object.keys(base.config ?? {}), ...Object.keys(mine.config ?? {}), ...Object.keys(theirs.config ?? {})])
  for (const k of keys) {
    const r = pick((base.config ?? {})[k], (mine.config ?? {})[k], (theirs.config ?? {})[k])
    if (r.conflict) conflicts.push({ nodeId: id, field: k })
    if (r.value !== undefined) config[k] = r.value
  }
  return { id, type: type.value, config, ...(pos.value ? { position: pos.value } : {}) }
}

/**
 * "Reload and reapply" after a 409, PER FIELD: the draft someone else saved (`theirs`) with this editor's own changes since `base` (what it last loaded or
 * saved) put back on top. A node is merged key by key (each config key, the type, the position): a field only one side changed takes that side's value, so
 * my prompt edit never reverts their edit of the node's other fields. A field BOTH changed to different values keeps mine and is listed in `conflicts`.
 * A node I added or they added is kept; a node one side removed goes unless the other side edited it (then it stays, listed with field `*`).
 * An edge I added is kept when both its ends exist; an edge I removed is removed; an edge they added stays.
 */
export function reapplyWithConflicts(base: Graph, mine: Graph, theirs: Graph): { graph: Graph; conflicts: MergeConflict[] } {
  const conflicts: MergeConflict[] = []
  const B = new Map(base.nodes.map((n) => [n.id, n]))
  const M = new Map(mine.nodes.map((n) => [n.id, n]))
  const T = new Map(theirs.nodes.map((n) => [n.id, n]))
  const ids = [...new Set([...theirs.nodes.map((n) => n.id), ...mine.nodes.map((n) => n.id)])]
  const nodes: GraphNode[] = []
  for (const id of ids) {
    const b = B.get(id)
    const m = M.get(id)
    const t = T.get(id)
    if (m && t) nodes.push(b ? mergeNode(b, m, t, conflicts) : same(m, t) ? m : mergeNode({ id, type: m.type, config: {} }, m, t, conflicts)) // added on both sides: field by field against an empty base
    else if (m && !t) {
      if (!b) nodes.push(m) // I added it
      else if (same(m, b)) continue // they removed it and I left it alone
      else (nodes.push(m), conflicts.push({ nodeId: id, field: '*' })) // they removed what I edited: mine stays
    } else if (t && !m) {
      if (!b) nodes.push(t) // they added it
      else if (same(t, b)) continue // I removed it and they left it alone
      else conflicts.push({ nodeId: id, field: '*' }) // I removed what they edited: my removal stands
    }
  }
  const have = new Set(nodes.map((n) => n.id))
  const key = (e: GraphEdge) => e.id ?? edgeId(e)
  const baseEdges = new Set(base.edges.map(key))
  const myEdges = new Set(mine.edges.map(key))
  const edges = theirs.edges.filter((e) => !(baseEdges.has(key(e)) && !myEdges.has(key(e))))
  const seen = new Set(edges.map(key))
  for (const e of mine.edges) if (!baseEdges.has(key(e)) && !seen.has(key(e))) (edges.push(e), seen.add(key(e)))
  return { graph: { nodes, edges: edges.filter((e) => have.has(e.source) && have.has(e.target)) }, conflicts }
}

export const reapply = (base: Graph, mine: Graph, theirs: Graph): Graph => reapplyWithConflicts(base, mine, theirs).graph

// ---- the Studio tour -----------------------------------------------------------------------------------------------------------------

/** What the browser remembers of the Studio tour: nothing yet (it starts by itself once), or that it was finished or skipped (it does not again; the Tour button re-runs it). */
export type StudioTourMemory = 'done' | 'skipped' | null
export const STUDIO_TOUR_KEY = 'aiPrism.agentStudioTour.v1'
export const parseTourMemory = (raw: string | null | undefined): StudioTourMemory => (raw === 'done' || raw === 'skipped' ? raw : null)
export const shouldAutoStartStudioTour = (mem: StudioTourMemory): boolean => mem === null
