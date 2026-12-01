// The Artifacts tab's pure logic (ui-polish-r3 SH3): the request URL, merging pages, what a card can do, where "Open" goes,
// and the copy for a failure. No React, no fetch (artifactsApi.ts and useArtifacts.ts use it).

export const KINDS = ['deck', 'spreadsheet', 'document', 'image'] as const
export type ArtifactKind = (typeof KINDS)[number]
export const SCOPES = ['mine', 'projects', 'shared_with_me', 'shared_by_me'] as const
export type ArtifactScope = (typeof SCOPES)[number]

/** One row of GET /api/artifacts (the exact shape of design section 2). */
export interface ArtifactItem {
  kind: ArtifactKind
  id: string
  title: string
  updatedAt: string
  updatedBy: string | null
  sessionId: string | null
  projectId: string | null
  share: { token: string; mode: 'snapshot' | 'live'; myRole: 'view' | 'edit' | 'manage' | 'owner' } | null
  /** true when the caller is not the owner (the creator of the source chat) */
  readOnly: boolean
  /** the creator of the source chat's e-mail, whoever authored the artifact */
  owner: string
}
export interface ArtifactsPage {
  items: ArtifactItem[]
  nextCursor: string | null
}
export interface ApiFailure {
  status: number
  code?: string | null
}

export interface ListParams {
  scope: ArtifactScope
  kind?: ArtifactKind | null
  q?: string | null
  cursor?: string | null
  limit?: number
}

export function listUrl({ scope, kind, q, cursor, limit }: ListParams): string {
  const p = new URLSearchParams({ scope })
  if (kind) p.set('kind', kind)
  if (q && q.trim()) p.set('q', q.trim())
  if (cursor) p.set('cursor', cursor)
  if (limit) p.set('limit', String(limit))
  return `/api/artifacts?${p.toString()}`
}

/** `next` appended to `prev`, a row already shown (same kind and id) dropped, the order kept. */
export function mergePages(prev: ArtifactItem[], next: ArtifactItem[]): ArtifactItem[] {
  const seen = new Set(prev.map((i) => `${i.kind}:${i.id}`))
  const out = [...prev]
  for (const i of next) {
    const k = `${i.kind}:${i.id}`
    if (seen.has(k)) continue
    seen.add(k)
    out.push(i)
  }
  return out
}

/** Delete is offered to the OWNER: `readOnly` is "the caller is not the creator of the artifact's chat" (D83). The server decides again. */
export const canDelete = (i: ArtifactItem): boolean => !i.readOnly

type Studio = { kind: 'deck' | 'sheet' | 'doc'; id: string } | null
/** "Open": the artifact's chat, and for a deck, sheet or document its studio on top. An image opens its chat. Null: no chat to go to. */
export function openPlan(i: ArtifactItem): { sessionId: string; studio: Studio } | { shareToken: string } | null {
  // an artifact shared with me (SH5: its row has no chat of mine): "Open" is the received share
  if (!i.sessionId) return i.share ? { shareToken: i.share.token } : null
  const studio: Studio = i.kind === 'deck' ? { kind: 'deck', id: i.id } : i.kind === 'spreadsheet' ? { kind: 'sheet', id: i.id } : i.kind === 'document' ? { kind: 'doc', id: i.id } : null
  return { sessionId: i.sessionId, studio }
}

/** The identity of a list request: the same key, the same list. */
export const listKey = (scope: ArtifactScope, kind: ArtifactKind | null, q: string): string => `${scope}|${kind ?? ''}|${q}`

/**
 * Whether the tab shows its loading state. A scope, kind or search change makes the list's key differ from the one the last answer
 * settled on in the SAME render, so the previous list's empty state never paints for the frame before the request starts.
 */
export const showsLoading = ({ loading, settledKey, key }: { loading: boolean; settledKey: string | null; key: string }): boolean => loading || settledKey !== key

/** The catalog key that explains a failure. `ctx` is what was being attempted. */
export function failureKey(f: ApiFailure | null | undefined, ctx: 'list' | 'delete'): string {
  if (f?.status === 0 || f?.code === 'network') return 'artifacts.error.network'
  if (f?.status === 403 && f.code === 'not_owner') return 'artifacts.error.notOwner'
  if (f?.status === 404) return 'artifacts.error.gone'
  return ctx === 'delete' ? 'artifacts.error.delete' : 'artifacts.error.list'
}

/** Share is offered to the OWNER of an artifact of a personal chat; a project chat is shared by membership and a received one is not hers to share. */
export const canShare = (i: ArtifactItem): boolean => !i.readOnly && i.projectId == null

/** The mode and role of the share a card carries (catalog keys), or null. */
export function shareBadge(i: ArtifactItem): { modeKey: string; roleKey: string } | null {
  return i.share ? { modeKey: `share.mode.${i.share.mode}`, roleKey: `share.role.${i.share.myRole}` } : null
}

/** GET: how many chat snapshots hold this artifact (they keep it after a delete). */
export const deleteImpactUrl = (i: Pick<ArtifactItem, 'kind' | 'id'>): string => `/api/artifacts/${encodeURIComponent(i.kind)}/${encodeURIComponent(i.id)}/chat-snapshots`
