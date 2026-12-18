// Pure rules of the admin queue of broad Studio-agent shares (agents-t8). The admin reads a DEFINITION (D6): the outline below is built from the
// graph the server returns for the version under review, as plain text, and nothing here runs or chats with the agent.

export function decisionReason(raw: string): { ok: true; reason: string } | { ok: false; error: 'required' | 'too_long' } {
  const v = raw.trim()
  if (!v) return { ok: false, error: 'required' }
  return v.length > 500 ? { ok: false, error: 'too_long' } : { ok: true, reason: v }
}

/** The reason on an approval is optional: blank is none (null), a typed one is trimmed and capped like a rejection's. */
export function approvalReason(raw: string): { ok: true; reason: string | null } | { ok: false; error: 'too_long' } {
  const v = raw.trim()
  if (!v) return { ok: true, reason: null }
  return v.length > 500 ? { ok: false, error: 'too_long' } : { ok: true, reason: v }
}

const CODES = new Set(['hash_mismatch', 'own_request', 'reason_required', 'reason_too_long', 'not_found', 'agents_disabled', 'expected_hash_required', 'invalid_status'])
export const adminShareErrorKey = (code: string) => `agents.shares.err.${CODES.has(code) ? code : 'generic'}`

export function connectorLabel(c: { kind: string; target: string | null; sends: boolean }): { kind: string; target: string | null } {
  return { kind: String(c.kind), target: c.target ?? null }
}

export interface OutlineNode {
  id: string
  type: string
  next: string[]
  detail: string | null
}
const MAX_NODES = 200
const MAX_DETAIL = 600
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** The read-only view of a graph: each node, what it leads to, and the instruction text it carries. Tolerates any malformed input. */
export function outlineGraph(graph: unknown): OutlineNode[] {
  if (!isObj(graph) || !Array.isArray(graph.nodes)) return []
  const edges = Array.isArray(graph.edges) ? graph.edges : []
  const nodes: OutlineNode[] = []
  for (const n of graph.nodes) {
    if (nodes.length >= MAX_NODES) break
    if (!isObj(n) || typeof n.id !== 'string' || typeof n.type !== 'string') continue
    const cfg = isObj(n.config) ? n.config : {}
    const text = [cfg.prompt, cfg.template, cfg.instructions, cfg.url, cfg.expression].find((x) => typeof x === 'string' && x)
    nodes.push({ id: n.id, type: n.type, next: [], detail: typeof text === 'string' ? text.slice(0, MAX_DETAIL) : null })
  }
  const byId = new Map(nodes.map((n) => [n.id, n]))
  for (const e of edges) {
    if (!isObj(e) || typeof e.source !== 'string' || typeof e.target !== 'string') continue
    const from = byId.get(e.source)
    if (from && byId.has(e.target)) from.next.push(e.target)
  }
  return nodes
}
