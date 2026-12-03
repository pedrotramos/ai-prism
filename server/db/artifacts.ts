// The Artifacts tab, the SQL (ui-polish-r3 SH3, design P3): GET /api/artifacts and DELETE /api/artifacts/:kind/:id.
//
// Every statement runs inside withTx (so row-level security applies as the caller) AND repeats the owner / membership rule in its
// WHERE (defence in depth: the isolation is app-level too, and the ids come from the client).
//
//   list    one UNION ALL over the four artifact tables. It selects metadata only (a title, never slides, spec, markdown or a Volume
//           path), joins chat_sessions for the project and the temporary-chat flag, and applies the keyset after the sort key
//           (updated_at DESC, kind DESC, id DESC): ties on the timestamp are broken by kind and id, and the timestamp travels in the
//           cursor as text at microsecond precision, so a page boundary never repeats or skips a row.
//           scope `mine`      what the caller CREATED in his personal (non-temporary) chats;
//           scope `projects`  every artifact (any author) of the project chats he is a member of NOW; another member's is readOnly.
//           scope `shared_with_me` / `shared_by_me` (SH6)  the ARTIFACT shares the caller is a valid recipient of / created: one item per
//           artifact (the newest share wins), newest share first. A share row is all a recipient has of a snapshot (the source rows are
//           not hers), so a received item carries the share's title and `sessionId: null`, and "open" goes to the share.
//           The OWNER of an artifact is the creator of its source chat, whoever authored it (D83): `owner` is that e-mail and
//           `readOnly` is "the caller is not that owner".
//   count   countChatSnapshotsTx: the live chat snapshots that still contain an artifact (the owner's delete confirmation).
//   delete the chat's creator deletes any artifact in the chat, including another member's (migration 0026,
//           aips_session_owner_delete); anyone else gets `not_owner` when he can read it and `not_found` when he cannot (another
//           user's id, a project he left, a missing row: one answer, so an id never confirms existence). The database also gates it (aips_owner_delete_gate,
//           restrictive) and derives the audit actor from app.user_email itself, never from a caller-set value;
//           a DATABASE trigger writes the `artifact.delete` row of a delete that really
//           happened, in the same transaction. An image returns its Volume path for the caller to remove after the commit.
import { withTx } from './pool.ts'
import type { DbClient, Ident } from './pool.ts'
import { MY_PROJECT_IDS_SQL } from '../ownerScopedWrites.ts'
import { artifactReadSql } from '../artifactAccess.ts'
import { ARTIFACT_KINDS, encodeArtifactCursor } from '../artifactsList.ts'
import type { ArtifactKind, ArtifactsQuery } from '../artifactsList.ts'

interface KindSpec {
  table: string
  /** the SQL expression of the list title */
  title: string
  /** the column the list orders by */
  at: string
  updatedBy: string
}
const KINDS: Record<ArtifactKind, KindSpec> = {
  deck: { table: 'chat_decks', title: 'a.title', at: 'coalesce(a.updated_at, a.created_at)', updatedBy: 'a.updated_by' },
  spreadsheet: { table: 'chat_spreadsheets', title: 'a.title', at: 'coalesce(a.updated_at, a.created_at)', updatedBy: 'a.updated_by' },
  document: { table: 'chat_documents', title: 'a.title', at: 'coalesce(a.updated_at, a.created_at)', updatedBy: 'a.updated_by' },
  // an image has no title and no editor: its prompt is the title, its creation the last change
  image: { table: 'chat_images', title: `left(coalesce(a.prompt, ''), 200)`, at: 'a.created_at', updatedBy: 'NULL::text' },
}

export interface ArtifactItem {
  kind: ArtifactKind
  id: string
  title: string
  updatedAt: string
  updatedBy: string | null
  sessionId: string | null
  projectId: string | null
  /** the share the caller reaches it by (received) or made it with (myRole 'owner'); null for what is her own or in a project */
  share: { token: string; mode: 'snapshot' | 'live'; myRole: 'view' | 'edit' | 'manage' | 'owner' } | null
  readOnly: boolean
  owner: string
}
export interface ArtifactsPage {
  items: ArtifactItem[]
  nextCursor: string | null
}

const TS_FORMAT = `'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'`

/** A LIKE pattern matching `text` literally, anywhere (backslash is the escape character). */
export function likeContains(text: string): string {
  return `%${text.replace(/[\\%_]/g, (m) => `\\${m}`)}%`
}

/** The page of `email`'s artifacts for a validated query, on an open transaction of the caller. */
export async function listArtifactsTx(c: DbClient, email: Ident, query: Pick<ArtifactsQuery, 'kind' | 'scope' | 'limit' | 'q' | 'cursor'>): Promise<ArtifactsPage> {
  if (!email) return { items: [], nextCursor: null }
  if (query.scope === 'shared_with_me' || query.scope === 'shared_by_me') return listSharedTx(c, email, query)
  const params: unknown[] = []
  const bind = (v: unknown) => (params.push(v), `$${params.length}`)
  const kinds = query.kind ? [query.kind] : [...ARTIFACT_KINDS]
  const limit = bind(query.limit + 1)
  let scope = `s.project_id IS NOT NULL AND s.project_id = ANY (${MY_PROJECT_IDS_SQL}) AND NOT s.ephemeral`
  if (query.scope === 'mine') {
    const me = bind(email)
    scope = `a.user_email = ${me} AND s.user_email = ${me} AND s.project_id IS NULL AND NOT s.ephemeral`
  }
  const pattern = query.q ? bind(likeContains(query.q)) : null
  const after = query.cursor ? { ts: bind(query.cursor.ts), kind: bind(query.cursor.kind), id: bind(query.cursor.id) } : null

  const branches = kinds.map((kind) => {
    const k = KINDS[kind]
    const filters = [scope]
    if (pattern) filters.push(`${k.title} ILIKE ${pattern} ESCAPE '\\'`)
    if (after) filters.push(`(${k.at}, '${kind}'::text, a.id) < (${after.ts}::timestamptz, ${after.kind}::text, ${after.id}::bigint)`)
    return `(SELECT '${kind}'::text AS kind, a.id, ${k.title} AS title, ${k.at} AS at, to_char(${k.at} AT TIME ZONE 'UTC', ${TS_FORMAT}) AS ts,
                    ${k.updatedBy} AS updated_by, s.user_email AS chat_owner, a.session_id, s.project_id
               FROM ${k.table} a JOIN chat_sessions s ON s.id = a.session_id
              WHERE ${filters.join(' AND ')}
              ORDER BY ${k.at} DESC, a.id DESC LIMIT ${limit})`
  })
  const r = await c.query(`SELECT * FROM (${branches.join('\n UNION ALL\n')}) x ORDER BY at DESC, kind DESC, id DESC LIMIT ${limit}`, params)
  const more = r.rows.length > query.limit
  const rows = r.rows.slice(0, query.limit)
  const last = rows[rows.length - 1]
  return {
    items: rows.map((x: Record<string, unknown>) => ({
      kind: x.kind as ArtifactKind,
      id: String(x.id),
      title: String(x.title ?? ''),
      updatedAt: String(x.ts).replace(/\.(\d{3})\d*Z$/, '.$1Z'),
      updatedBy: (x.updated_by as string | null) ?? null,
      sessionId: x.session_id != null ? String(x.session_id) : null,
      projectId: x.project_id != null ? String(x.project_id) : null,
      share: null,
      // the owner is the creator of the source chat (D83), not the author of the artifact
      readOnly: x.chat_owner !== email,
      owner: String(x.chat_owner),
    })),
    nextCursor: more && last ? encodeArtifactCursor({ ts: String(last.ts), kind: last.kind as ArtifactKind, id: String(last.id) }) : null,
  }
}

const ID_RE = /^[0-9]{1,18}$/
const ROLE_BY_RANK = ['view', 'view', 'edit', 'manage'] as const

/** The artifact shares of the caller (`shared_with_me` and `shared_by_me`), one item per artifact, keyset-paged on the share's date. */
async function listSharedTx(c: DbClient, email: Ident, query: Pick<ArtifactsQuery, 'kind' | 'scope' | 'limit' | 'q' | 'cursor'>): Promise<ArtifactsPage> {
  const params: unknown[] = []
  const bind = (v: unknown) => (params.push(v), `$${params.length}`)
  const mine = query.scope === 'shared_by_me'
  const me = bind(email)
  const where = [
    `s.kind = 'artifact'`,
    `ai_prism.aip_share_valid(s)`,
    mine ? `s.created_by = lower(${me}::text)` : `s.created_by <> lower(${me}::text) AND s.id = ANY ((SELECT ai_prism.aip_my_share_ids())::bigint[])`,
  ]
  if (query.kind) where.push(`s.artifact_kind = ${bind(query.kind)}::text`)
  if (query.q) where.push(`s.title ILIKE ${bind(likeContains(query.q))} ESCAPE '\\'`)
  const after = query.cursor ? `WHERE (x.created_at, x.kind, x.aid) < (${bind(query.cursor.ts)}::timestamptz, ${bind(query.cursor.kind)}::text, ${bind(query.cursor.id)}::bigint)` : ''
  const limit = bind(query.limit + 1)
  const r = await c.query(
    `SELECT x.*, to_char(x.created_at AT TIME ZONE 'UTC', ${TS_FORMAT}) AS ts FROM (
       SELECT DISTINCT ON (s.artifact_kind, s.artifact_id) s.token, s.mode, s.artifact_kind AS kind, s.artifact_id AS aid, s.title, s.created_at,
              s.created_by, s.session_id, coalesce(ai_prism.aip_share_rank(s.id), 1) AS rank
         FROM shares s WHERE ${where.join(' AND ')}
        ORDER BY s.artifact_kind, s.artifact_id, s.created_at DESC, s.id DESC) x
      ${after}
      ORDER BY x.created_at DESC, x.kind DESC, x.aid DESC LIMIT ${limit}`,
    params
  )
  const more = r.rows.length > query.limit
  const rows = r.rows.slice(0, query.limit)
  const last = rows[rows.length - 1]
  return {
    items: rows.map((x: Record<string, unknown>) => ({
      kind: x.kind as ArtifactKind,
      id: String(x.aid),
      title: String(x.title ?? ''),
      updatedAt: String(x.ts).replace(/\.(\d{3})\d*Z$/, '.$1Z'),
      updatedBy: null,
      // the owner opens her chat; a recipient of a snapshot has no chat to open, only the share
      sessionId: mine && x.session_id != null ? String(x.session_id) : null,
      projectId: null,
      share: { token: String(x.token), mode: x.mode as 'snapshot' | 'live', myRole: mine ? ('owner' as const) : (ROLE_BY_RANK[Math.min(Math.max(Number(x.rank), 1), 3)] ?? 'view') },
      readOnly: !mine,
      owner: String(x.created_by),
    })),
    nextCursor: more && last ? encodeArtifactCursor({ ts: String(last.ts), kind: last.kind as ArtifactKind, id: String(last.aid) }) : null,
  }
}

/**
 * How many LIVE chat snapshots (not revoked, not expired) of the artifact's chat contain the artifact: what the owner's delete
 * confirmation names ("copies of the chat keep this artifact"). Only the chat's creator asks; anyone else, a missing id and a bad kind
 * are null (one answer). Artifact shares are not counted: they are deleted together with the artifact.
 */
export async function countChatSnapshotsTx(c: DbClient, email: Ident, kind: ArtifactKind, id: unknown): Promise<number | null> {
  const spec = KINDS[kind]
  if (!email || !spec || !ID_RE.test(String(id))) return null
  const own = await c.query(`SELECT a.session_id FROM ${spec.table} a JOIN chat_sessions s ON s.id = a.session_id WHERE a.id = $1 AND lower(s.user_email) = lower($2::text)`, [id, email])
  const sessionId = own.rows[0]?.session_id
  if (sessionId == null) return null
  const r = await c.query(
    `SELECT count(*)::int AS n FROM shares s
      WHERE s.session_id = $1 AND s.kind = 'chat' AND s.mode = 'snapshot' AND s.revoked_at IS NULL AND (s.expires_at IS NULL OR s.expires_at > now())
        AND s.snapshot -> 'artifacts' @> $2::jsonb`,
    [sessionId, JSON.stringify([{ kind, id: String(id) }])]
  )
  return Number(r.rows[0]?.n ?? 0)
}

export type DeleteResult = { status: 'deleted'; imagePath?: string } | { status: 'not_found' } | { status: 'not_owner' }

/** The delete of one artifact on an open transaction of the caller (see the header for the three outcomes). */
export async function deleteArtifactTx(c: DbClient, email: Ident, kind: ArtifactKind, id: unknown): Promise<DeleteResult> {
  const spec = KINDS[kind]
  if (!email || !spec || !ID_RE.test(String(id))) return { status: 'not_found' }
  const sel = await c.query(
    `SELECT s.user_email AS chat_owner
       FROM ${spec.table} a JOIN chat_sessions s ON s.id = a.session_id
      WHERE a.id = $1
        AND ((s.project_id IS NULL AND (a.user_email = $2 OR s.user_email = $2)) OR (s.project_id IS NOT NULL AND s.project_id = ANY (${MY_PROJECT_IDS_SQL})))`,
    [id, email]
  )
  const row = sel.rows[0]
  if (!row) {
    // a live recipient (of the chat or of the artifact itself) can read it but never deletes it: only the owner does (D83)
    const seen = await c.query(`SELECT 1 FROM ${spec.table} a WHERE a.id = $1 AND ${artifactReadSql('a', '$2', kind)}`, [id, email])
    return seen.rows.length ? { status: 'not_owner' } : { status: 'not_found' }
  }
  if (row.chat_owner !== email) return { status: 'not_owner' }
  // the audit row is the database's: an AFTER DELETE trigger writes it for a row that really went (0026), with the actor derived
  // from app.user_email. This marker only says the delete came through this route (a cascade from a chat delete, the sweep, writes
  // nothing); its value is never stored.
  await c.query(`SELECT set_config('app.artifact_audit_actor', 'api', true)`)
  const del = await c.query(
    `DELETE FROM ${spec.table} a
      WHERE a.id = $1 AND EXISTS (SELECT 1 FROM chat_sessions s WHERE s.id = a.session_id AND s.user_email = $2)
      RETURNING ${kind === 'image' ? 'a.volume_path' : 'a.id'} AS v`,
    [id, email]
  )
  if (!del.rows.length) return { status: 'not_found' }
  return kind === 'image' && del.rows[0].v ? { status: 'deleted', imagePath: String(del.rows[0].v) } : { status: 'deleted' }
}

export function listArtifacts(email: Ident, token: Ident, query: Parameters<typeof listArtifactsTx>[2]): Promise<ArtifactsPage> {
  return withTx(email, token, (c: DbClient) => listArtifactsTx(c, email, query))
}

export function countChatSnapshots(email: Ident, token: Ident, kind: ArtifactKind, id: unknown): Promise<number | null> {
  return withTx(email, token, (c: DbClient) => countChatSnapshotsTx(c, email, kind, id))
}

export function deleteArtifact(email: Ident, token: Ident, kind: ArtifactKind, id: unknown): Promise<DeleteResult> {
  return withTx(email, token, (c: DbClient) => deleteArtifactTx(c, email, kind, id))
}
