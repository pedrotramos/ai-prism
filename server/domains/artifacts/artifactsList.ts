// The Artifacts tab, the pure part (ui-polish-r3 SH3, design P3): validation of GET /api/artifacts' query and the keyset cursor.
// The SQL is in server/db/artifacts.ts; the routes in server/domains/artifacts/routes/artifacts.ts.

export const ARTIFACT_KINDS = ['deck', 'spreadsheet', 'document', 'image'] as const
export type ArtifactKind = (typeof ARTIFACT_KINDS)[number]

/**
 * Served: what the caller owns, the project chats she belongs to, (SH6) the artifact shares she received or made, and (V6) `all`: one item per artifact she can reach by
 * any of those routes. The default of the QUERY stays `mine` (the client asks for `all` as its default tab).
 */
export const ARTIFACT_SCOPES = ['mine', 'projects', 'shared_with_me', 'shared_by_me', 'all'] as const
export type ArtifactScope = (typeof ARTIFACT_SCOPES)[number]

export const DEFAULT_LIMIT = 30
export const MAX_LIMIT = 50
export const MAX_QUERY_CHARS = 100

/** The row after which a page starts: the exact timestamp (microseconds, as text), then the kind and id that break ties. */
export interface ArtifactCursor {
  ts: string
  kind: ArtifactKind
  id: string
}

export interface ArtifactsQuery {
  ok: true
  kind: ArtifactKind | null
  scope: ArtifactScope
  limit: number
  q: string | null
  cursor: ArtifactCursor | null
  /** F6: one project of the caller's own (scope=projects only). ANDed onto the membership scope, never a replacement for it. */
  projectId: string | null
}
export type ArtifactsQueryError = { ok: false; status: 400; error: string }

const TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/
const ID_RE = /^[0-9]{1,18}$/
const CURSOR_MAX_CHARS = 200

export function encodeArtifactCursor(c: ArtifactCursor): string {
  return Buffer.from(JSON.stringify({ ts: c.ts, kind: c.kind, id: c.id })).toString('base64url')
}

/** The cursor, or null when the string is not one of ours (never trusts its content: it reaches SQL as bound parameters, but is still validated). */
export function decodeArtifactCursor(raw: unknown): ArtifactCursor | null {
  if (typeof raw !== 'string' || !raw || raw.length > CURSOR_MAX_CHARS || !/^[A-Za-z0-9_-]+$/.test(raw)) return null
  try {
    const v = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'))
    if (!v || typeof v.ts !== 'string' || !TS_RE.test(v.ts) || Number.isNaN(Date.parse(v.ts))) return null
    if (!(ARTIFACT_KINDS as readonly string[]).includes(v.kind)) return null
    if (typeof v.id !== 'string' || !ID_RE.test(v.id)) return null
    return { ts: v.ts, kind: v.kind, id: v.id }
  } catch {
    return null
  }
}

const fail = (error: string): ArtifactsQueryError => ({ ok: false, status: 400, error })
const one = (v: unknown): string | undefined | null => (v === undefined ? undefined : typeof v === 'string' ? v : null) // null = not a single string

/** Validates the query string of GET /api/artifacts. */
export function parseArtifactsQuery(query: Record<string, unknown> = {}): ArtifactsQuery | ArtifactsQueryError {
  const kind = one(query.kind)
  if (kind === null || (kind !== undefined && !(ARTIFACT_KINDS as readonly string[]).includes(kind))) return fail('invalid_kind')
  const scope = one(query.scope)
  if (scope === null) return fail('invalid_scope')
  if (scope !== undefined && !(ARTIFACT_SCOPES as readonly string[]).includes(scope)) return fail('invalid_scope')

  let limit = DEFAULT_LIMIT
  const rawLimit = one(query.limit)
  if (rawLimit === null || (rawLimit !== undefined && !/^[0-9]+$/.test(rawLimit))) return fail('invalid_limit')
  if (rawLimit !== undefined) {
    const n = Number(rawLimit)
    if (!Number.isSafeInteger(n) || n < 1) return fail('invalid_limit')
    limit = Math.min(n, MAX_LIMIT)
  }

  const rawQ = one(query.q)
  if (rawQ === null) return fail('invalid_query')
  const q = (rawQ ?? '').trim()
  if (q.length > MAX_QUERY_CHARS) return fail('invalid_query')

  const rawCursor = one(query.cursor)
  if (rawCursor === null) return fail('invalid_cursor')
  const cursor = rawCursor === undefined || rawCursor === '' ? null : decodeArtifactCursor(rawCursor)
  if (rawCursor && !cursor) return fail('invalid_cursor')

  // F6: `projectId` narrows scope=projects to one project. It is only a filter: the SQL still requires membership, so a project the caller is not in is an empty page.
  const rawProject = one(query.projectId)
  let projectId: string | null = null
  if (rawProject !== undefined) {
    if (rawProject === null || scope !== 'projects' || !/^[0-9]{1,18}$/.test(rawProject) || /^0+$/.test(rawProject)) return fail('invalid_project_id')
    projectId = rawProject.replace(/^0+/, '')
  }

  return { ok: true, kind: (kind as ArtifactKind | undefined) ?? null, scope: (scope as ArtifactScope | undefined) ?? 'mine', limit, q: q || null, cursor, projectId }
}
