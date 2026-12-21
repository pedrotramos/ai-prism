// What data a chat holds, for the disclosure before it is exposed to other people (ui-polish-r3, D84).
//
//   summarizeDataSources(messages) → DataSource[]
//
// Read from `chat_messages.sources` (the answer's citation registry, migration 0018) and, for a message with no sources, from the
// NAMES of its tool calls. The result carries kinds, labels and counts only: never rows, arguments, results or explorer links, so
// the disclosure itself discloses nothing.
//
// `obo` marks data fetched with the signed-in user's own token (Unity Catalog, Genie, vector search, external MCP services): the
// kind of data whose read UC audits under the first person, and which another member of a project then reads through the chat
// without UC ever seeing it. A web page or an attachment is not OBO data. The move into a project needs an acknowledgment when any
// source is OBO.
import type { SourceKind } from './domains/chat/citations.ts'

export type DataSourceKind = SourceKind | 'genie-one' | 'vector-search'

export interface DataSource {
  kind: DataSourceKind
  /** The table's full name, the Genie space or service title, the file name. Never a value from a result. */
  label: string
  obo: boolean
  /** In how many answers of the chat the source was consulted. */
  count: number
}

/** The slice of a chat message (db.listMessages / the preview query) this reads. */
export interface SourceMessage {
  sources?: { kind?: unknown; title?: unknown; fullName?: unknown }[] | null
  tool_calls?: { name?: unknown; label?: unknown }[] | null
}

const OBO_KINDS: ReadonlySet<string> = new Set(['uc-table', 'genie', 'genie-one', 'vector-search', 'index', 'document', 'uc-function', 'mcp'])
const SOURCE_KINDS: ReadonlySet<string> = new Set(['uc-table', 'genie', 'document', 'index', 'web', 'file', 'uc-function', 'mcp'])
const LABEL_MAX = 200

/** The data kind of a tool call by its name (server/domains/chat/tools.ts: genie__<space>, ask_genie_one, vs__<index>, mcp_<slug>__<tool>, uc__<catalog>__<schema>__<name>); null for a tool that fetches no governed data. */
export function kindOfToolName(name: unknown): DataSourceKind | null {
  const n = typeof name === 'string' ? name : ''
  if (n === 'ask_genie_one') return 'genie-one'
  if (n.startsWith('genie__')) return 'genie'
  if (n.startsWith('vs__')) return 'vector-search'
  if (n.startsWith('mcp_')) return 'mcp'
  if (n.startsWith('uc__')) return 'uc-function'
  return null // web_search, web_fetch, python, artifact and memory tools
}

const clean = (v: unknown): string => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, LABEL_MAX) : '')

export function summarizeDataSources(messages: readonly SourceMessage[]): DataSource[] {
  const found = new Map<string, DataSource>()
  const add = (kind: DataSourceKind, label: string) => {
    const key = `${kind}\u0000${label}`
    const hit = found.get(key)
    if (hit) hit.count++
    else found.set(key, { kind, label, obo: OBO_KINDS.has(kind), count: 1 })
  }
  for (const m of messages) {
    const sources = Array.isArray(m?.sources) ? m.sources : []
    const known = sources.filter((s) => typeof s?.kind === 'string' && SOURCE_KINDS.has(s.kind))
    if (known.length) {
      // one answer counts a source once, however many times it cited it
      const seen = new Set<string>()
      for (const s of known) {
        const kind = s.kind as DataSourceKind
        const label = clean(s.fullName) || clean(s.title) || kind
        if (seen.has(`${kind}\u0000${label}`)) continue
        seen.add(`${kind}\u0000${label}`)
        add(kind, label)
      }
      continue
    }
    const seen = new Set<string>()
    for (const t of Array.isArray(m?.tool_calls) ? m.tool_calls : []) {
      const kind = kindOfToolName(t?.name)
      if (!kind) continue
      const label = clean(t?.label) || clean(t?.name) || kind
      if (seen.has(`${kind}\u0000${label}`)) continue
      seen.add(`${kind}\u0000${label}`)
      add(kind, label)
    }
  }
  // governed (OBO) data first, then by how often it was used, then by name: a stable order for the dialog and the tests
  return [...found.values()].sort((a, b) => Number(b.obo) - Number(a.obo) || b.count - a.count || a.label.localeCompare(b.label))
}
