import type { CatalogAgent } from '../../lib/agentCatalog.ts'

// The pure part of the Agents tab: which filter shows which cards, the counts, and why a list is empty. One catalog, three sources; the
// source badge is the only distinction between agents, the filters just narrow the list.

/** An agent of GET /api/agent-catalog as the tab reads it: the composer's fields plus what the drawer shows. */
export interface HubAgent extends CatalogAgent {
  subtype?: string
  streaming?: boolean
  runsAs?: 'invoker' | 'app'
  publishedVersion?: number
  updatedAt?: string
}
export type HubSource = CatalogAgent['source']
export interface SourceStatus {
  source: HubSource
  ok: boolean
  error?: 'timeout' | 'unavailable'
}

export const HUB_FILTERS = ['all', 'mine', 'shared', 'unity', 'a2a'] as const
export type HubFilter = (typeof HUB_FILTERS)[number]

const fold = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()

const MATCH: Record<HubFilter, (a: HubAgent) => boolean> = {
  all: () => true,
  // what she owns; a shared Studio agent (editor or user) is "Compartilhados comigo"; a Unity or A2A agent is neither: it is the org's
  mine: (a) => a.access === 'owner',
  shared: (a) => a.source === 'studio' && a.access !== 'owner',
  unity: (a) => a.source === 'unity',
  a2a: (a) => a.source === 'a2a',
}

/** The cards of one filter that match the search (name or description, accent and case insensitive); the server's order is kept. */
export function filterHubAgents(agents: readonly HubAgent[], filter: HubFilter, query: string): HubAgent[] {
  const q = fold(query.trim())
  return agents.filter((a) => MATCH[filter](a) && (!q || fold(a.name).includes(q) || fold(a.description ?? '').includes(q)))
}

/** How many cards each filter holds (the search does not change them: they say what a click would show). */
export function countByFilter(agents: readonly HubAgent[]): Record<HubFilter, number> {
  const out = { all: 0, mine: 0, shared: 0, unity: 0, a2a: 0 }
  for (const f of HUB_FILTERS) out[f] = agents.filter(MATCH[f]).length
  return out
}

const FILTER_SOURCE: Partial<Record<HubFilter, HubSource>> = { unity: 'unity', a2a: 'a2a' }

/** The source that did not answer, for the filter in view (all: any source); undefined when every source in view answered. */
export function failedSource(sources: readonly SourceStatus[], filter: HubFilter): SourceStatus | undefined {
  const only = FILTER_SOURCE[filter]
  if (filter !== 'all' && !only) return undefined
  return sources.find((s) => !s.ok && (filter === 'all' || s.source === only))
}

/** Why that source failed ('timeout' or 'unavailable'); null when every source in view answered. */
export function sourceNote(sources: readonly SourceStatus[], filter: HubFilter): 'timeout' | 'unavailable' | null {
  const failed = failedSource(sources, filter)
  return failed ? (failed.error ?? 'unavailable') : null
}

export type EmptyKind = 'none' | 'filter' | 'search' | 'source' | 'source_failed'

/**
 * Why the list in view is empty (null: it is not). A Unity Gateway or A2A filter with no card is "source": those sources have no agent for
 * her (today they are not wired yet), a calm state, never an error; a source that failed to answer is "source_failed".
 */
export function emptyKind(i: { total: number; shown: number; filter: HubFilter; query: string; sources: readonly SourceStatus[] }): EmptyKind | null {
  if (i.shown > 0) return null
  if (i.total === 0) return 'none'
  if (i.query.trim()) return 'search'
  if (FILTER_SOURCE[i.filter]) return sourceNote(i.sources, i.filter) ? 'source_failed' : 'source'
  return 'filter'
}

/** The 404 `agents_disabled` the catalog answers when the admin turned agents off (api.getJSON throws the server's `error` as the message). */
export function isCatalogDisabled(e: unknown): boolean {
  return e instanceof Error && e.message === 'agents_disabled'
}

/** The line under a card: whose it is, in words. A Unity or A2A agent has no owner to name (the card never carries one). */
export function accessLine(a: Pick<HubAgent, 'source' | 'access' | 'ownerLabel'>): { key: string; vars?: Record<string, string> } {
  if (a.source !== 'studio') return { key: 'agentsHub.access.org' }
  if (a.access === 'owner') return { key: 'agentsHub.access.owner' }
  return a.ownerLabel ? { key: 'agentsHub.access.sharedBy', vars: { owner: a.ownerLabel } } : { key: 'agentsHub.access.shared' }
}
