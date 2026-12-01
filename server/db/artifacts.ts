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
//           The OWNER of an artifact is the creator of its source chat, whoever authored it (D83): `owner` is that e-mail and
//           `readOnly` is "the caller is not that owner".
//   delete  the chat's creator deletes any artifact in the chat, including another member's (migration 0026,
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
  /** SH5/SH6 fill this in (the share the caller reaches it by); null for what is his own or in a project */
  share: null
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

export type DeleteResult = { status: 'deleted'; imagePath?: string } | { status: 'not_found' } | { status: 'not_owner' }

const ID_RE = /^[0-9]{1,18}$/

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

export function deleteArtifact(email: Ident, token: Ident, kind: ArtifactKind, id: unknown): Promise<DeleteResult> {
  return withTx(email, token, (c: DbClient) => deleteArtifactTx(c, email, kind, id))
}
