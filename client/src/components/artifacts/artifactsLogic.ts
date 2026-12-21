// The Artifacts tab's pure logic (ui-polish-r3 SH3): the request URL, merging pages, what a card can do, where "Open" goes,
// and the copy for a failure. No React, no fetch (artifactsApi.ts and useArtifacts.ts use it).

export const KINDS = ['deck', 'spreadsheet', 'document', 'image'] as const
export type ArtifactKind = (typeof KINDS)[number]
/** "all" ("Todos") is the default tab (V6): one item per artifact the caller can reach, whatever the route. */
export const SCOPES = ['all', 'mine', 'projects', 'shared_with_me', 'shared_by_me'] as const
export type ArtifactScope = (typeof SCOPES)[number]
export const DEFAULT_SCOPE: ArtifactScope = 'all'

/** Why the caller sees an artifact (scope=all). Mirrors shared/artifactVersions.ts ArtifactAccess. */
export const ACCESS_LEVELS = ['owner', 'project', 'chat_live_manage', 'chat_live_edit', 'chat_live_view', 'manage', 'edit', 'all_versions', 'versions', 'legacy_snapshot'] as const
export type ArtifactAccess = (typeof ACCESS_LEVELS)[number]
export type ArtifactPhase = 'idle' | 'generating' | 'reviewing'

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
  // scope=all only
  access?: ArtifactAccess
  versionNo?: number
  versionCount?: number
  phase?: ArtifactPhase
  /** the version numbers a `versions` share lists */
  sharedVersionNos?: number[]
  /** the card's preview; null when thumbnails are off or there is nothing to draw (an image uses /api/images) */
  thumbnailUrl?: string | null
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
  /** the project page: one project of the caller's (scope=projects only; the server ANDs it onto membership) */
  projectId?: string | null
}

export function listUrl({ scope, kind, q, cursor, limit, projectId }: ListParams): string {
  const p = new URLSearchParams({ scope })
  if (projectId) p.set('projectId', projectId)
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
export const listKey = (scope: ArtifactScope, kind: ArtifactKind | null, q: string, projectId: string | null = null): string => `${scope}|${kind ?? ''}|${q}${projectId ? `|p${projectId}` : ''}`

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

/** The catalog key of the access badge (scope=all), or null for a row from another scope. An unknown value from a newer server shows no badge rather than a raw key. */
export function accessBadgeKey(i: Pick<ArtifactItem, 'access'>): string | null {
  return i.access && (ACCESS_LEVELS as readonly string[]).includes(i.access) ? `artifacts.access.${i.access}` : null
}

/** "v3": the version a card is at (an image has none). For a `versions` share it is the newest version she was given. */
export function versionChip(i: Pick<ArtifactItem, 'kind' | 'versionNo'>): string | null {
  return i.kind !== 'image' && Number.isInteger(i.versionNo) && (i.versionNo as number) >= 1 ? `v${i.versionNo}` : null
}

/** "3, 7": the versions a `versions` share lists, in order; null when the item is not one. */
export function sharedVersionsList(i: Pick<ArtifactItem, 'sharedVersionNos'>): string | null {
  const n = i.sharedVersionNos
  return Array.isArray(n) && n.length ? [...n].filter(Number.isInteger).sort((a, b) => a - b).join(', ') : null
}

/** An AI edit holds the artifact now (generating or reviewing). */
export const isBusy = (i: Pick<ArtifactItem, 'phase'>): boolean => i.phase === 'generating' || i.phase === 'reviewing'
