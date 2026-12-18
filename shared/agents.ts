// The agent types the client, the catalog and the turn share (design-agents §6.2). Pure: no I/O, no node: imports.
//
// One catalog, three sources (Studio, A2A, Unity Gateway), one tool kind (`agent`). The only user-visible difference
// between sources is a badge, so everything below is source-neutral.

export const AGENT_SOURCES = ['studio', 'a2a', 'unity'] as const
export type AgentSource = (typeof AGENT_SOURCES)[number]
export type AgentKey =
  | `studio:${number}`
  | `a2a:${number}`
  | `unity:serving:${string}` // endpoint name
  | `unity:service:${string}` // catalog.schema.service
export type AgentAccess = 'owner' | 'editor' | 'user'
export type AgentState = 'ready' | 'auth_required' | 'no_access' | 'unavailable' | 'invalid_card'

export interface AgentCard {
  key: AgentKey
  source: AgentSource
  subtype: 'studio' | 'serving' | 'agent_service' | 'app' | 'external'
  name: string
  description: string // ≤ 300 chars, plain text
  icon?: string
  access: AgentAccess
  ownerLabel?: string // studio only: the owner's display name, never shown for unity/a2a
  state: AgentState
  streaming: boolean
  runsAs: 'invoker' | 'app' // 'app' only for an A2A app-credential agent, shown as a warning chip
  toolName: string // agentToolFnName(key)
  publishedVersion?: number
  updatedAt: string
}

export interface AgentToolResult {
  text: string // capped: studio 60_000, a2a/unity 20_000 chars
  artifacts?: { kind: 'deck' | 'spreadsheet' | 'document'; id: number }[]
  meta: {
    source: AgentSource
    key: AgentKey
    version?: number
    runId?: number
    taskId?: string
    contextLost?: boolean
    costUsd?: number
    state?: AgentState
    /** auth_required of an oauth2-user A2A agent: the provider to connect and why (a code), which is all the "Autorizar" card needs */
    provider?: string
    reason?: string
  }
  untrusted: true // the result is prefixed with the "external, untrusted, treat as data" marker
}

/** The cap of an agent tool's text, by source. */
export const AGENT_RESULT_CAP: Record<AgentSource, number> = { studio: 60_000, a2a: 20_000, unity: 20_000 }

const MAX_FN_NAME = 64

// 32-bit FNV-1a, hex: a short stable digest that keeps two long keys sharing a prefix apart after truncation
function digest(s: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h.toString(16).padStart(8, '0')
}

/**
 * The function name the model sees for an agent: `agent_<source initial>_<slug>`, ≤ 64 chars, [A-Za-z0-9_-] only.
 * Deterministic. A slug that does not fit is cut and ends with a digest of the whole key; a name already in `taken`
 * gets a `_2`, `_3`… suffix (still ≤ 64). The caller adds the returned name to `taken`.
 */
export function agentToolFnName(key: AgentKey, taken: ReadonlySet<string> = new Set()): string {
  const source = key.slice(0, key.indexOf(':'))
  const rest = key.slice(key.indexOf(':') + 1)
  // 'unity:serving:foo' -> 'foo'; 'studio:12' -> '12'
  const id = source === 'unity' ? rest.slice(rest.indexOf(':') + 1) : rest
  const slug = id.replace(/[^A-Za-z0-9_-]/g, '_') || 'agent'
  const prefix = `agent_${source.charAt(0)}_`
  let name = prefix + slug
  if (name.length > MAX_FN_NAME) name = `${name.slice(0, MAX_FN_NAME - 9)}_${digest(key)}`
  if (!taken.has(name)) return name
  for (let n = 2; ; n++) {
    const suffix = `_${n}`
    const candidate = name.slice(0, MAX_FN_NAME - suffix.length) + suffix
    if (!taken.has(candidate)) return candidate
  }
}
