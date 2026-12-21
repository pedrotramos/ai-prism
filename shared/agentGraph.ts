// The Studio agent graph (item 11): the zod schema of every node, the v1 node catalog, the run limits and validateGraph.
// Pure and browser-safe: the editor validates with the same function the server runs before a save or a run.
//
// An agent is a graph, a JSON of `nodes` and `edges`. `config` is per node type; `{{input}}` and `{{<nodeId>.output}}`
// are the only template references. Every refusal is { code, path, nodeId? } with a STABLE code a test pins:
//   graph_invalid          not an object with `nodes` and `edges` arrays
//   graph_too_large        more than MAX_NODES nodes or MAX_EDGES edges
//   node_invalid           a node without a valid id (letters, digits, _ and -, ≤ 40) or type
//   node_duplicate_id      the same id twice
//   node_type_unknown      a type outside NODE_TYPES
//   config_invalid         the config does not fit the node type's schema
//   edge_unknown_node      an edge whose source or target is not a node
//   trigger_missing        no trigger node of the kind the run needs (manual or chat)
//   trigger_multiple       more than one trigger node
//   trigger_has_input      an edge into a trigger
//   cycle                  the graph is not acyclic
//   node_unreachable       a node no path from the trigger reaches
//   output_missing         no output node
//   if_handle_invalid      an edge out of an `if` that is not the `true` or the `false` handle
//   tools_too_many         an agent node lists more than MAX_AGENT_TOOLS tools
//   agent_ref_forbidden    an agent node lists an agent tool (depth 1: no recursion, no laundering)
import { z } from 'zod'

export const NODE_TYPES = ['trigger_manual', 'trigger_chat', 'llm', 'agent', 'if', 'merge', 'approval', 'output_reply', 'output_artifact'] as const
export type NodeType = (typeof NODE_TYPES)[number]

export const MAX_NODES = 60
export const MAX_EDGES = 200
export const MAX_AGENT_TOOLS = 20
const MAX_TEXT = 20_000

/** Run limits: the defaults a run gets and the hard caps a graph or a caller can raise them to (design §2). */
export interface RunLimits {
  maxSteps: number
  nodeTimeoutMs: number
  runTimeoutMs: number
  concurrency: number
  maxOutputChars: number
  /** longest the run may spend waiting for humans (union of all waits, counted once); design-agents §6.10 */
  maxWaitMs: number
  /** approvals one run may ask for, approval nodes and per-call approvals together */
  maxApprovals: number
}
// nodeTimeoutMs and runTimeoutMs meter ACTIVE time only (waiting for an approval does not spend them); the wait has maxWaitMs
export const RUN_LIMIT_DEFAULTS: RunLimits = { maxSteps: 200, nodeTimeoutMs: 120_000, runTimeoutMs: 270_000, concurrency: 4, maxOutputChars: 2_000_000, maxWaitMs: 300_000, maxApprovals: 20 }
export const RUN_LIMIT_CAPS: RunLimits = { maxSteps: 1000, nodeTimeoutMs: 600_000, runTimeoutMs: 3_600_000, concurrency: 8, maxOutputChars: 2_000_000, maxWaitMs: 3_600_000, maxApprovals: 100 }

/** Anything that is not a positive number falls back to the default; anything above the cap is lowered to it. */
export function clampRunLimits(want: Partial<Record<keyof RunLimits, unknown>> = {}): RunLimits {
  const out = { ...RUN_LIMIT_DEFAULTS }
  for (const k of Object.keys(out) as (keyof RunLimits)[]) {
    const v = want[k]
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) out[k] = Math.min(RUN_LIMIT_CAPS[k], Math.floor(v))
  }
  return out
}

// A tool ref as the chat sends it ({kind, …}); buildToolDefs validates the rest per kind.
const ToolRef = z.looseObject({ kind: z.string().min(1).max(40) })
const Text = z.string().max(MAX_TEXT)
const Model = z.string().min(1).max(200)
const Temperature = z.number().min(0).max(2)

export const IF_OPS = ['contains', 'not_contains', 'equals', 'not_equals', 'empty', 'not_empty'] as const
export const ARTIFACT_KINDS = ['deck', 'spreadsheet', 'document'] as const

export const NODE_CONFIG = {
  trigger_manual: z.strictObject({}),
  trigger_chat: z.strictObject({}),
  llm: z.strictObject({ prompt: Text.min(1), system: Text.optional(), model: Model.optional(), temperature: Temperature.optional() }),
  agent: z.strictObject({ instructions: Text, prompt: Text.min(1), model: Model.optional(), temperature: Temperature.optional(), tools: z.array(ToolRef).max(MAX_AGENT_TOOLS).default([]) }),
  if: z.strictObject({ left: Text, op: z.enum(IF_OPS), right: Text.optional() }),
  merge: z.strictObject({ mode: z.enum(['concat', 'first']).optional() }),
  approval: z.strictObject({ message: z.string().max(500).optional() }),
  output_reply: z.strictObject({ template: Text.min(1) }),
  output_artifact: z.strictObject({ kind: z.enum(ARTIFACT_KINDS), title: z.string().min(1).max(200), template: Text.min(1) }),
} as const satisfies Record<NodeType, z.ZodType>

export type NodeCategory = 'trigger' | 'ai' | 'logic' | 'approval' | 'output'
const CATEGORY: Record<NodeType, NodeCategory> = {
  trigger_manual: 'trigger',
  trigger_chat: 'trigger',
  llm: 'ai',
  agent: 'ai',
  if: 'logic',
  merge: 'logic',
  approval: 'approval',
  output_reply: 'output',
  output_artifact: 'output',
}

/**
 * The node catalog the editor builds its palette and inspector from, generated from the schemas above so the two cannot
 * drift. `labelKey` is an i18n key (the UI task adds the strings); `outputs` are the source handles of the node.
 */
export const NODE_CATALOG = {
  version: 1,
  categories: ['trigger', 'ai', 'logic', 'approval', 'output'] as NodeCategory[],
  nodes: Object.fromEntries(
    NODE_TYPES.map((t) => [
      t,
      {
        category: CATEGORY[t],
        labelKey: `agents.node.${t}`,
        inputs: CATEGORY[t] === 'trigger' ? 0 : 1,
        outputs: t === 'if' ? ['true', 'false'] : CATEGORY[t] === 'output' ? [] : ['out'],
        config: z.toJSONSchema(NODE_CONFIG[t]) as Record<string, unknown>,
      },
    ])
  ) as Record<NodeType, { category: NodeCategory; labelKey: string; inputs: number; outputs: string[]; config: Record<string, unknown> }>,
}

export interface GraphNode {
  id: string
  type: NodeType
  config: Record<string, unknown>
  position?: { x: number; y: number }
}
export interface GraphEdge {
  id?: string
  source: string
  target: string
  sourceHandle?: string
}
export interface Graph {
  nodes: GraphNode[]
  edges: GraphEdge[]
}
export type RunTrigger = 'manual' | 'chat'
export interface GraphError {
  code: string
  path: string
  nodeId?: string
}
export interface GraphValidation {
  ok: boolean
  errors: GraphError[]
}

const NODE_ID = /^[A-Za-z0-9_-]{1,40}$/

// What leaves the workspace or reaches a recipient other than the invoker. `readOnly` is the MCP tool's readOnlyHint:
// absent means unknown, which counts as outward (fail closed).
const OUTWARD_KINDS = new Set(['web-search', 'web-fetch', 'a2a', 'agent', 'mcp-external'])
/**
 * Classifies a tool RESOLVER built by the server (buildToolDefs). `readOnly` is honoured only here, where the server set it.
 * A tool ref written in a graph is never trusted: see isOutwardRef.
 */
export function isOutwardSend(ref: { kind?: unknown; readOnly?: unknown }): boolean {
  if (typeof ref?.kind !== 'string' || !OUTWARD_KINDS.has(ref.kind)) return false
  return !(ref.kind === 'mcp-external' && ref.readOnly === true)
}

/** Classifies a tool REF as authored in a graph: a graph-supplied `readOnly` is ignored, so it cannot hide a destination. */
export function isOutwardRef(ref: { kind?: unknown }): boolean {
  return typeof ref?.kind === 'string' && OUTWARD_KINDS.has(ref.kind)
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

export function validateGraph(graph: unknown, opts: { trigger: RunTrigger }): GraphValidation {
  const errors: GraphError[] = []
  const add = (code: string, path: string, nodeId?: string) => errors.push(nodeId === undefined ? { code, path } : { code, path, nodeId })
  if (!isObj(graph) || !Array.isArray(graph.nodes) || !Array.isArray(graph.edges)) return { ok: false, errors: [{ code: 'graph_invalid', path: '' }] }
  if (graph.nodes.length > MAX_NODES || graph.edges.length > MAX_EDGES) return { ok: false, errors: [{ code: 'graph_too_large', path: graph.nodes.length > MAX_NODES ? 'nodes' : 'edges' }] }

  const types = new Map<string, NodeType>()
  graph.nodes.forEach((raw: unknown, i: number) => {
    const path = `nodes[${i}]`
    if (!isObj(raw) || typeof raw.id !== 'string' || !NODE_ID.test(raw.id) || typeof raw.type !== 'string') return add('node_invalid', path)
    const id = raw.id
    if (types.has(id)) return add('node_duplicate_id', `${path}.id`, id)
    if (!(NODE_TYPES as readonly string[]).includes(raw.type)) return add('node_type_unknown', `${path}.type`, id)
    const type = raw.type as NodeType
    types.set(id, type)
    // an oversized tools list is refused by its length alone, before zod visits a single item (the cap is also in the
    // schema, as a second line); the detailed code stays tools_too_many
    if (type === 'agent' && isObj(raw.config) && Array.isArray(raw.config.tools) && raw.config.tools.length > MAX_AGENT_TOOLS) return add('tools_too_many', `${path}.config.tools`, id)
    const parsed = NODE_CONFIG[type].safeParse(raw.config ?? {})
    if (!parsed.success) return add('config_invalid', `${path}.config`, id)
    if (type === 'agent') {
      const tools = (parsed.data as { tools: { kind: string }[] }).tools
      if (tools.length > MAX_AGENT_TOOLS) add('tools_too_many', `${path}.config.tools`, id)
      if (tools.some((t) => t.kind === 'agent')) add('agent_ref_forbidden', `${path}.config.tools`, id)
    }
  })

  const out = new Map<string, string[]>()
  const indeg = new Map<string, number>([...types.keys()].map((k) => [k, 0]))
  graph.edges.forEach((raw: unknown, i: number) => {
    const path = `edges[${i}]`
    if (!isObj(raw) || typeof raw.source !== 'string' || typeof raw.target !== 'string' || !types.has(raw.source) || !types.has(raw.target)) return add('edge_unknown_node', path)
    const { source, target } = raw as { source: string; target: string; sourceHandle?: unknown }
    if (types.get(source) === 'if' && raw.sourceHandle !== 'true' && raw.sourceHandle !== 'false') add('if_handle_invalid', path, source)
    if (CATEGORY[types.get(target)!] === 'trigger') add('trigger_has_input', path, target)
    out.set(source, [...(out.get(source) ?? []), target])
    indeg.set(target, (indeg.get(target) ?? 0) + 1)
  })

  const triggers = [...types].filter(([, t]) => CATEGORY[t] === 'trigger')
  const wanted: NodeType = opts.trigger === 'chat' ? 'trigger_chat' : 'trigger_manual'
  if (triggers.length > 1) add('trigger_multiple', 'nodes')
  else if (triggers[0]?.[1] !== wanted) add('trigger_missing', 'nodes')

  // Kahn: whatever never reaches in-degree 0 sits on a cycle
  const left = new Map(indeg)
  const queue = [...left].filter(([, d]) => d === 0).map(([k]) => k)
  let seen = 0
  while (queue.length) {
    const n = queue.shift()!
    seen++
    for (const m of out.get(n) ?? []) {
      left.set(m, left.get(m)! - 1)
      if (left.get(m) === 0) queue.push(m)
    }
  }
  if (seen < types.size) add('cycle', 'edges')

  if (triggers.length === 1) {
    const reach = new Set<string>([triggers[0]![0]])
    const stack = [triggers[0]![0]]
    while (stack.length) for (const m of out.get(stack.pop()!) ?? []) if (!reach.has(m)) (reach.add(m), stack.push(m))
    for (const id of types.keys()) if (!reach.has(id)) add('node_unreachable', 'nodes', id)
  }
  if (![...types.values()].some((t) => CATEGORY[t] === 'output')) add('output_missing', 'nodes')

  return { ok: errors.length === 0, errors }
}

/** The outward sends a graph can make, for the admin who reviews a broad-share request and for the approval node. */
export function outwardSends(graph: { nodes: { id: string; type: string; config?: Record<string, unknown> }[] }): { nodeId: string; kind: string; target: string | null; sends: true }[] {
  const res: { nodeId: string; kind: string; target: string | null; sends: true }[] = []
  for (const n of graph.nodes ?? []) {
    if (n.type !== 'agent') continue
    const tools = ((n.config ?? {}) as { tools?: { kind?: string; connectionName?: unknown; key?: unknown; readOnly?: unknown }[] }).tools ?? []
    for (const t of tools) {
      if (!isOutwardRef(t)) continue
      const target = typeof t.connectionName === 'string' ? t.connectionName : typeof t.key === 'string' ? t.key : null
      res.push({ nodeId: n.id, kind: t.kind as string, target, sends: true })
    }
  }
  return res
}
