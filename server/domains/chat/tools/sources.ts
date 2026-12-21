import { logger } from '../../../log.ts'
import { workspaceHostOf, type SourceSeed } from '../citations.ts'
import { parseGenieAssets, type GenieAssetRefs } from '../../genie/genieProvenance.ts'
import { verifyAssets } from '../../../assetVerify.ts'

/** The tool kinds that can produce a source: the policy and the per-result tag exist only when one of them is in the turn. */
export const SOURCE_TOOL_KINDS: ReadonlySet<string> = new Set(['genie', 'genie-one', 'vector-search', 'web-search', 'web-fetch', 'uc', 'mcp-external'])

/** "Abrir no Catalog Explorer": https://{workspace host}/explore/data/{catalog}/{schema}/{table}. Three-part names only. */
export function explorerUrlFor(fullName: string, env: Record<string, string | undefined> = process.env): string | undefined {
  const parts = String(fullName ?? '').split('.')
  if (parts.length !== 3 || parts.some((p) => !p)) return undefined
  const raw = String(env.DATABRICKS_HOST || '').trim()
  if (!raw) return undefined
  try {
    const host = new URL(/^[a-z]+:\/\//i.test(raw) ? raw : `https://${raw}`).host
    return `https://${host}/explore/data/${parts.map(encodeURIComponent).join('/')}`
  } catch {
    return undefined
  }
}

type VerifiedAssets = Awaited<ReturnType<typeof verifyAssets>>

type SeedEnv = Record<string, string | undefined>

/** https://{workspace host}{path}: only from DATABRICKS_HOST, never from text. */
function workspaceLink(path: string, env: SeedEnv): string | undefined {
  const host = workspaceHostOf(env)
  return host ? `https://${host}${path}` : undefined
}

/**
 * Genie (a space or Genie One): the sources one call yields, in order. Everything comes from structured data or from
 * workspace links the user's own token confirmed (verifyAssets); a link exists only for an asset the user can see.
 *   1. the routed Genie Agents   2. the UC assets (metric views, then views, then tables)   3. the knowledge snippets
 *   4. earlier Genie One threads 5. Genie One itself (its deep link), or for a direct per-space call the space itself
 * Assets come first so the per-call cap drops threads and the self entry before an asset.
 */
export function genieAssetSeeds(input: {
  refs: GenieAssetRefs
  verified: VerifiedAssets
  via: 'Genie One' | { agentTitle: string }
  self?: { kind: 'genie'; title: 'Genie One'; url?: string } | { kind: 'genie-agent'; spaceId: string; title: string }
  rows?: number
  env?: SeedEnv
}): SourceSeed[] {
  const { refs, verified, self, env = process.env } = input
  const oParam = /^\d{1,20}$/.test(String(env.DATABRICKS_WORKSPACE_ID ?? '').trim()) ? `?o=${String(env.DATABRICKS_WORKSPACE_ID).trim()}` : ''
  const roomUrl = (spaceId: string, visible: boolean) => (visible ? workspaceLink(`/genie/rooms/${spaceId}${oParam}`, env) : undefined)
  const seeds: SourceSeed[] = []

  const agentTitle = (spaceId: string, fallback: string) => verified.agents.find((a) => a.spaceId === spaceId)?.title || fallback
  for (const a of refs.agents) {
    const v = verified.agents.find((x) => x.spaceId === a.spaceId)
    const title = agentTitle(a.spaceId, a.linkText) || 'Genie Agent'
    const explorerUrl = roomUrl(a.spaceId, !!v?.visible)
    seeds.push({ kind: 'genie-agent', title, via: 'Genie One', ...(explorerUrl ? { explorerUrl } : {}) })
  }
  const routed = refs.agents.length === 1 ? agentTitle(refs.agents[0]!.spaceId, refs.agents[0]!.linkText) : ''
  const via = typeof input.via === 'string' ? (routed ? `Genie Agent ${routed}` : input.via) : `Genie Agent ${input.via.agentTitle}`

  const order = { 'uc-metric-view': 0, 'uc-view': 1, 'uc-table': 2 } as const
  const assets = refs.tables
    .map((name, i) => {
      const v = verified.tables.find((t) => t.fullName === name)
      return { name, kind: v?.kind ?? ('uc-table' as const), visible: !!v?.visible, i }
    })
    .sort((x, y) => order[x.kind] - order[y.kind] || x.i - y.i)
  const rows = Number.isFinite(input.rows) && (input.rows as number) > 0 ? input.rows : undefined
  assets.forEach((t, i) => {
    const explorerUrl = t.visible ? explorerUrlFor(t.name, env) : undefined
    seeds.push({ kind: t.kind, title: t.name.split('.').pop() || t.name, fullName: t.name, via, ...(i === 0 && rows !== undefined ? { rows } : {}), ...(explorerUrl ? { explorerUrl } : {}) })
  })

  if (refs.snippets > 0) seeds.push({ kind: 'knowledge', title: routed || 'Genie One', via: 'Genie One', count: Math.min(99, refs.snippets) })
  for (const t of refs.threads.slice(0, 2)) {
    const url = workspaceLink(`/one/chat/threads/${t.threadId}`, env)
    seeds.push({ kind: 'genie-thread', title: t.linkText || 'Genie One', via: 'Genie One', ...(url ? { url } : {}) })
  }
  if (self?.kind === 'genie') seeds.push({ kind: 'genie', title: self.title, ...(self.url ? { url: self.url } : {}) })
  else if (self?.kind === 'genie-agent') {
    const v = verified.agents.find((x) => x.spaceId === self.spaceId)
    const explorerUrl = roomUrl(self.spaceId, !!v?.visible)
    seeds.push({ kind: 'genie-agent', title: v?.title || self.title, ...(explorerUrl ? { explorerUrl } : {}) })
  }
  return seeds
}

const linkSourcesOn = (env: SeedEnv): boolean => !/^(off|0|false)$/i.test(String(env.GENIE_ONE_LINK_SOURCES ?? '').trim())

function logProvenance(kind: 'one' | 'space', refs: GenieAssetRefs, verified: VerifiedAssets): void {
  const typed = (k: string) => verified.tables.filter((t) => t.visible && t.kind === k).length
  logger.info(
    `genie_provenance kind=${kind} agents=${refs.agents.length} tables=${refs.tables.length} metric_views=${typed('uc-metric-view')} views=${typed('uc-view')} snippets=${refs.snippets} threads=${refs.threads.length} unclassified=${refs.unclassified} verify_ms=${verified.ms} verify_failed=${verified.failed}`
  )
}

/** Genie One: parse the answer, verify what it named with the user's token, build the seeds. Never throws. */
export async function genieOneSeeds(input: {
  token: string
  text: string
  state: { conversation_id?: string; deep_link?: string | null; query_items?: Array<{ sql?: string | null }> }
  rowCount: number
  signal?: AbortSignal
  env?: SeedEnv
  fetchImpl?: typeof fetch
}): Promise<SourceSeed[]> {
  const env = input.env ?? process.env
  const empty: VerifiedAssets = { tables: [], agents: [], failed: 0, ms: 0 }
  try {
    const host = workspaceHostOf(env) ?? ''
    const refs = parseGenieAssets({ text: input.text, queryItems: input.state.query_items ?? [], deepLink: input.state.deep_link ?? null, conversationId: input.state.conversation_id ?? '', workspaceHost: host, linkSources: linkSourcesOn(env) })
    const verified = await verifyAssets(input.token, refs, { signal: input.signal, host, ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}) })
    logProvenance('one', refs, verified)
    return genieAssetSeeds({ refs, verified, via: 'Genie One', self: { kind: 'genie', title: 'Genie One', ...(refs.deepLink ? { url: refs.deepLink } : {}) }, rows: input.rowCount, env })
  } catch {
    return genieAssetSeeds({ refs: { agents: [], tables: [], threads: [], snippets: 0, deepLink: null, unclassified: 0 }, verified: empty, via: 'Genie One', self: { kind: 'genie', title: 'Genie One' }, env })
  }
}

const GENIE_SQL_FENCE_RE = /```sql\s*\n([\s\S]*?)\n?```/gi

/** A direct per-space call: the tables of EVERY sql fence, then the space itself as a genie-agent. Never throws. */
export async function genieSpaceSeeds(input: { token: string; spaceId: string; title: string; resultText: string; rowCount: number; signal?: AbortSignal; env?: SeedEnv; fetchImpl?: typeof fetch }): Promise<SourceSeed[]> {
  const env = input.env ?? process.env
  const self = { kind: 'genie-agent' as const, spaceId: input.spaceId, title: input.title }
  try {
    const host = workspaceHostOf(env) ?? ''
    const fences = [...String(input.resultText ?? '').matchAll(GENIE_SQL_FENCE_RE)].map((m) => ({ sql: m[1] ?? '' }))
    const refs = parseGenieAssets({ text: '', queryItems: fences, conversationId: '', workspaceHost: host, linkSources: false })
    const verifyRefs = { agents: [{ spaceId: input.spaceId, linkText: input.title }], tables: refs.tables }
    const verified = await verifyAssets(input.token, verifyRefs, { signal: input.signal, host, ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}) })
    logProvenance('space', refs, verified)
    return genieAssetSeeds({ refs, verified, via: { agentTitle: input.title }, self, rows: input.rowCount, env })
  } catch {
    return [{ kind: 'genie-agent', title: input.title }]
  }
}

const DOC_COLUMNS = ['file_name', 'filename', 'path', 'source', 'doc_name', 'document', 'title', 'url']

const PAGE_COLUMNS = ['page', 'page_number', 'page_num', 'page_no']

/** Vector Search: one `document` source per distinct document (and page) among the hits, else one `index` source. */
export function vectorSourceSeeds(indexName: string, columns: string[], rows: unknown[][]): SourceSeed[] {
  if (!Array.isArray(rows) || !rows.length) return []
  const lower = (columns || []).map((c) => String(c).toLowerCase())
  const at = (names: string[]) => names.map((n) => lower.indexOf(n)).find((i) => i >= 0) ?? -1
  const docCol = at(DOC_COLUMNS)
  const pageCol = at(PAGE_COLUMNS)
  const via = String(indexName).split('.').pop() || String(indexName)
  if (docCol < 0) return [{ kind: 'index', title: via, fullName: indexName }]
  const out: SourceSeed[] = []
  const seen = new Set<string>()
  for (const r of rows) {
    const raw = String(r?.[docCol] ?? '').trim()
    if (!raw) continue
    const title = raw.split(/[\\/]/).filter(Boolean).pop() || raw
    const page = pageCol >= 0 && r?.[pageCol] != null && String(r[pageCol]).trim() ? String(r[pageCol]).trim() : undefined
    const key = `${raw}\u0000${page ?? ''}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ kind: 'document', title, via, ...(page ? { page } : {}) })
    if (out.length >= 10) break
  }
  return out.length ? out : [{ kind: 'index', title: via, fullName: indexName }]
}

/** web_fetch: only the URL that passed the provenance check; the page title (else the host) names it. */
export function webFetchSourceSeeds(url: string, title?: string): SourceSeed[] {
  try {
    const u = new URL(String(url))
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return []
    return [{ kind: 'web', title: String(title || '').trim() || u.hostname, url: u.toString(), via: u.hostname }]
  } catch {
    return []
  }
}

/** A UC function: its three-part name, from the resolver ref. */
export function ucFunctionSourceSeeds(ref: { catalog?: string; schema?: string; name?: string } | null | undefined): SourceSeed[] {
  if (!ref?.catalog || !ref.schema || !ref.name) return []
  return [{ kind: 'uc-function', title: ref.name, fullName: `${ref.catalog}.${ref.schema}.${ref.name}`, via: 'Função do Unity Catalog' }]
}

/** An external MCP tool: titled by its label and named by its connection. The result is untrusted: its text is never used. */
export function mcpSourceSeeds(resolver: { kind?: string; label?: string; connectionName?: string; ref?: { connectionName?: string } | null }): SourceSeed[] {
  if (resolver?.kind !== 'mcp-external') return []
  const title = String(resolver.label || '').trim()
  if (!title) return []
  const via = String(resolver.ref?.connectionName || resolver.connectionName || '').trim()
  return [{ kind: 'mcp', title, ...(via ? { via } : {}) }]
}
