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
import { artifactReadSql } from '../domains/artifacts/artifactAccess.ts'
import { ARTIFACT_KINDS, encodeArtifactCursor } from '../domains/artifacts/artifactsList.ts'
import type { ArtifactKind, ArtifactsQuery } from '../domains/artifacts/artifactsList.ts'
import { attachThumbnailUrls, thumbnailFlag } from '../domains/artifacts/thumbnails/urls.ts'
import type { ThumbItem } from '../domains/artifacts/thumbnails/urls.ts'
import type { ArtifactAccess, ArtifactPhase } from '../../shared/artifactVersions.ts'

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
  // scope=all only (V6): why the caller sees it, and what a card says about its versions
  access?: ArtifactAccess
  versionNo?: number
  versionCount?: number
  phase?: ArtifactPhase
  /** the version numbers a `versions` share lists (and nothing else of the artifact) */
  sharedVersionNos?: number[]
  /** the card's preview (server/domains/artifacts/routes/artifactThumbnails.ts); null when ARTIFACT_THUMBNAILS is off, for an image, or when no readable head exists. Set by listArtifacts only. */
  thumbnailUrl?: string | null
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
export async function listArtifactsTx(c: DbClient, email: Ident, query: Pick<ArtifactsQuery, 'kind' | 'scope' | 'limit' | 'q' | 'cursor'> & { projectId?: string | null }): Promise<ArtifactsPage> {
  if (!email) return { items: [], nextCursor: null }
  if (query.scope === 'shared_with_me' || query.scope === 'shared_by_me') return listSharedTx(c, email, query)
  if (query.scope === 'all') return listAllTx(c, email, query)
  const params: unknown[] = []
  const bind = (v: unknown) => (params.push(v), `$${params.length}`)
  const kinds = query.kind ? [query.kind] : [...ARTIFACT_KINDS]
  const limit = bind(query.limit + 1)
  let scope = `s.project_id IS NOT NULL AND s.project_id = ANY (${MY_PROJECT_IDS_SQL}) AND NOT s.ephemeral`
  // F6: one project. AND-ed onto the membership scope above (never instead of it): a project the caller is not in stays an empty page.
  if (query.scope === 'projects' && query.projectId) scope += ` AND s.project_id = ${bind(query.projectId)}::bigint`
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

// ---- scope=all: "Todos os acessíveis" (versioning-v6) -----------------------------------------------------------------------------------------------------------
// Every route into an artifact, as one UNION ALL, then ONE row per (kind, id): the highest rank wins (the newest date breaks a tie), THEN the keyset applies, so a page
// boundary never repeats or skips an artifact even when two routes carry different dates. The sets of ids the caller reaches (her projects, the chats and artifacts
// shared with her live, her valid shares, the versions they list) come from the database functions ONCE, in a materialized CTE: a branch reads them as an InitPlan on
// that one row, so the work does not grow with the number of artifacts (no per-row function call). Metadata only: never a slide, a cell or a markdown body.
//
//   rank  access            route
//   50    owner             her own artifact of a personal chat
//   40    project           any artifact of a project chat she belongs to now
//   36/35 manage / edit     an artifact shared with her live (rank 3 / 2): an ARTIFACT-level grant outranks any CHAT-level one
//   34/33/32 chat_live_manage / chat_live_edit / chat_live_view   a chat shared with her live
//   21    all_versions      an artifact shared with her live (view): every version, future ones included
//   11    versions          a `versions` share: ONLY the sealed versions it lists (never the head: she cannot read it)
//   10    legacy_snapshot   a frozen copy (a content snapshot made before versions)
// ACCESS_RANK below is the ONE table: the SQL takes its numbers from it (rankOf), and a table test holds every pair of accesses to a defined winner.
// Superseded rows (a legacy duplicate the backfill linked to its newest copy) are hidden only from a caller who can reach that successor (delta m); a temporary chat is never
// listed. A received item has no chat of hers to open: its `share` is the way in (a second statement finds the token for the rows of the PAGE only).
export const ACCESS_RANK: Readonly<Record<ArtifactAccess, number>> = Object.freeze({
  owner: 50, project: 40, manage: 36, edit: 35, chat_live_manage: 34, chat_live_edit: 33, chat_live_view: 32, all_versions: 21, versions: 11, legacy_snapshot: 10,
})
const rankOf = (a: ArtifactAccess): number => ACCESS_RANK[a]
/** The access that wins when one artifact is reached by both: the higher rank (the ranks are all distinct). */
export const strongerAccess = (a: ArtifactAccess, b: ArtifactAccess): ArtifactAccess => (ACCESS_RANK[a] >= ACCESS_RANK[b] ? a : b)
const VERSIONED = new Set<ArtifactKind>(['deck', 'spreadsheet', 'document'])
/** The share (kind, mode) that explains a received access: where "open" goes. */
const SHARE_OF: Record<string, { kind: 'chat' | 'artifact'; mode: 'live' | 'snapshot' }> = {
  chat_live_manage: { kind: 'chat', mode: 'live' }, chat_live_edit: { kind: 'chat', mode: 'live' }, chat_live_view: { kind: 'chat', mode: 'live' },
  manage: { kind: 'artifact', mode: 'live' }, edit: { kind: 'artifact', mode: 'live' }, all_versions: { kind: 'artifact', mode: 'live' },
  versions: { kind: 'artifact', mode: 'snapshot' }, legacy_snapshot: { kind: 'artifact', mode: 'snapshot' },
}
const ROLE_OF_ACCESS = (a: string): 'view' | 'edit' | 'manage' => (a.endsWith('manage') ? 'manage' : a.endsWith('edit') ? 'edit' : 'view')

const ACC_CTE = `acc AS MATERIALIZED (SELECT
    (ai_prism.aip_my_project_ids())::bigint[] AS projects,
    ai_prism.aip_my_live_session_ids(1) AS s1, ai_prism.aip_my_live_session_ids(2) AS s2, ai_prism.aip_my_live_session_ids(3) AS s3,
    ai_prism.aip_my_live_artifact_ids('deck', 1) AS deck_1, ai_prism.aip_my_live_artifact_ids('deck', 2) AS deck_2, ai_prism.aip_my_live_artifact_ids('deck', 3) AS deck_3,
    ai_prism.aip_my_live_artifact_ids('spreadsheet', 1) AS spreadsheet_1, ai_prism.aip_my_live_artifact_ids('spreadsheet', 2) AS spreadsheet_2, ai_prism.aip_my_live_artifact_ids('spreadsheet', 3) AS spreadsheet_3,
    ai_prism.aip_my_live_artifact_ids('document', 1) AS document_1, ai_prism.aip_my_live_artifact_ids('document', 2) AS document_2, ai_prism.aip_my_live_artifact_ids('document', 3) AS document_3,
    ai_prism.aip_my_live_artifact_ids('image', 1) AS image_1,
    (ai_prism.aip_my_share_ids())::bigint[] AS sids,
    ai_prism.aip_my_shared_version_ids() AS vids)`
// the cast makes it an array EXPRESSION: `x = ANY ((SELECT col FROM acc))` would read as ANY over sub-select rows
const acc = (col: string) => `((SELECT ${col} FROM acc)::bigint[])`

/** One page of every artifact the caller reaches, one item each, highest access first on a tie of the date. */
async function listAllTx(c: DbClient, email: Ident, query: Pick<ArtifactsQuery, 'kind' | 'limit' | 'q' | 'cursor'>): Promise<ArtifactsPage> {
  const params: unknown[] = []
  const bind = (v: unknown) => (params.push(v), `$${params.length}`)
  const me = bind(email)
  const pattern = query.q ? bind(likeContains(query.q)) : null
  const kinds = query.kind ? [query.kind] : [...ARTIFACT_KINDS]
  const limit = bind(query.limit + 1)
  const after = query.cursor ? `WHERE (x.at, x.kind, x.id) < (${bind(query.cursor.ts)}::timestamptz, ${bind(query.cursor.kind)}::text, ${bind(query.cursor.id)}::bigint)` : ''
  const like = (expr: string) => (pattern ? ` AND ${expr} ILIKE ${pattern} ESCAPE '\\'` : '')

  const branches: string[] = []
  for (const kind of kinds) {
    const k = KINDS[kind]
    const versioned = VERSIONED.has(kind)
    const vno = versioned ? 'greatest(a.version_no, 1)' : '1'
    const phase = versioned ? `CASE WHEN a.tweak_claim IS NOT NULL AND a.tweak_claim_until > now() THEN (CASE a.version_phase WHEN 'reviewing' THEN 'reviewing' ELSE 'generating' END) ELSE 'idle' END` : `'idle'`
    // the caller can read the head that replaced this copy: the same read rule as artifactReadSql, from the CTE's sets (no function call per row)
    const reach = (h: string) =>
      `(EXISTS (SELECT 1 FROM chat_sessions rs WHERE rs.id = ${h}.session_id AND ((rs.project_id IS NULL AND (${h}.user_email = ${me} OR rs.user_email = ${me})) OR (rs.project_id IS NOT NULL AND rs.project_id = ANY (${acc('projects')})))) ` +
      `OR ${h}.session_id = ANY (${acc('s1')}) OR ${h}.id = ANY (${acc(`${kind}_1`)}))`
    const live = versioned ? ` AND (a.superseded_by IS NULL OR NOT EXISTS (SELECT 1 FROM ${k.table} h WHERE h.id = a.superseded_by AND ${reach('h')}))` : ''
    const cols = (rank: string, access: string, session: string, project: string, owner: string) =>
      `SELECT '${kind}'::text AS kind, a.id, ${k.title} AS title, ${k.at} AS at, ${k.updatedBy} AS updated_by, ${rank} AS rank, ${access} AS access, ${vno}::int AS version_no, ${vno}::int AS version_count,
              ${phase} AS phase, NULL::int[] AS shared_nos, ${session}::bigint AS session_id, ${project}::bigint AS project_id, ${owner}::text AS chat_owner`
    // owner / project
    branches.push(
      `${cols(`CASE WHEN s.project_id IS NULL THEN ${rankOf('owner')} ELSE ${rankOf('project')} END`, `CASE WHEN s.project_id IS NULL THEN 'owner' ELSE 'project' END`, 'a.session_id', 's.project_id', 's.user_email')}
         FROM ${k.table} a JOIN chat_sessions s ON s.id = a.session_id
        WHERE NOT s.ephemeral AND ((a.user_email = ${me} AND s.user_email = ${me} AND s.project_id IS NULL) OR (s.project_id IS NOT NULL AND s.project_id = ANY (${acc('projects')})))${like(k.title)}${live}`
    )
    // a chat shared with her live (the chat row is not hers to read: no join)
    branches.push(
      `${cols(`CASE WHEN a.session_id = ANY (${acc('s3')}) THEN ${rankOf('chat_live_manage')} WHEN a.session_id = ANY (${acc('s2')}) THEN ${rankOf('chat_live_edit')} ELSE ${rankOf('chat_live_view')} END`, `CASE WHEN a.session_id = ANY (${acc('s3')}) THEN 'chat_live_manage' WHEN a.session_id = ANY (${acc('s2')}) THEN 'chat_live_edit' ELSE 'chat_live_view' END`, 'a.session_id', 'NULL', 'NULL')}
         FROM ${k.table} a WHERE a.session_id = ANY (${acc('s1')})${like(k.title)}${live}`
    )
    // the artifact itself shared with her live
    const edit = kind === 'image' ? null : { m: acc(`${kind}_3`), e: acc(`${kind}_2`) }
    branches.push(
      `${cols(edit ? `CASE WHEN a.id = ANY (${edit.m}) THEN ${rankOf('manage')} WHEN a.id = ANY (${edit.e}) THEN ${rankOf('edit')} ELSE ${rankOf('all_versions')} END` : `${rankOf('all_versions')}`, edit ? `CASE WHEN a.id = ANY (${edit.m}) THEN 'manage' WHEN a.id = ANY (${edit.e}) THEN 'edit' ELSE 'all_versions' END` : `'all_versions'`, 'a.session_id', 'NULL', 'NULL')}
         FROM ${k.table} a WHERE a.id = ANY (${acc(`${kind}_1`)})${like(k.title)}${live}`
    )
    if (versioned) {
      // a `versions` share: the sealed versions it lists, never the head (the caller cannot read it: aipv_share_read is the policy that lets these rows out)
      branches.push(
        `SELECT * FROM (SELECT v.artifact_kind AS kind, v.artifact_id AS id, (array_agg(v.title ORDER BY v.version_no DESC))[1] AS title, max(v.created_at) AS at, NULL::text AS updated_by,
                ${rankOf('versions')} AS rank, 'versions'::text AS access, max(v.version_no)::int AS version_no, count(*)::int AS version_count, 'idle'::text AS phase, array_agg(v.version_no ORDER BY v.version_no) AS shared_nos,
                NULL::bigint AS session_id, NULL::bigint AS project_id, NULL::text AS chat_owner
           FROM artifact_versions v WHERE v.artifact_kind = '${kind}' AND v.id = ANY (${acc('vids')}) AND v.sealed_at IS NOT NULL GROUP BY v.artifact_kind, v.artifact_id) vv
          WHERE true${like('vv.title')}`
      )
    }
    // a frozen copy made before versions (a manifest v2 is a `versions` share, above)
    branches.push(
      `SELECT s.artifact_kind AS kind, s.artifact_id AS id, s.title AS title, s.created_at AS at, NULL::text AS updated_by, ${rankOf('legacy_snapshot')} AS rank, 'legacy_snapshot'::text AS access, 1 AS version_no, 1 AS version_count,
              'idle'::text AS phase, NULL::int[] AS shared_nos, NULL::bigint AS session_id, NULL::bigint AS project_id, NULL::text AS chat_owner
         FROM shares s WHERE s.kind = 'artifact' AND s.mode = 'snapshot' AND s.artifact_kind = '${kind}' AND s.id = ANY (${acc('sids')}) AND s.snapshot ->> 'v' IS DISTINCT FROM '2'${like('s.title')}`
    )
  }
  const r = await c.query(
    `WITH ${ACC_CTE}
     SELECT x.*, to_char(x.at AT TIME ZONE 'UTC', ${TS_FORMAT}) AS ts FROM (
       SELECT DISTINCT ON (u.kind, u.id) u.* FROM (${branches.join('\n UNION ALL\n')}) u ORDER BY u.kind, u.id, u.rank DESC, u.at DESC) x
      ${after}
      ORDER BY x.at DESC, x.kind DESC, x.id DESC LIMIT ${limit}`,
    params
  )
  const more = r.rows.length > query.limit
  const rows = r.rows.slice(0, query.limit)
  const last = rows[rows.length - 1]
  // the way in for what is not hers: the share that explains each received row (one statement for the page, never one per row)
  const received = rows.filter((x: Record<string, unknown>) => x.access !== 'owner' && x.access !== 'project')
  const via = new Map<string, { token: string; mode: 'snapshot' | 'live'; owner: string }>()
  if (received.length) {
    const s = await c.query(
      `SELECT DISTINCT ON (x.kind, x.id) x.kind, x.id, s.token, s.mode, s.created_by
         FROM unnest($1::text[], $2::bigint[], $3::bigint[], $4::text[], $5::text[]) AS x(kind, id, sid, skind, smode)
         JOIN shares s ON s.id = ANY ((SELECT ai_prism.aip_my_share_ids())::bigint[])
          AND ((s.kind = 'artifact' AND s.artifact_kind = x.kind AND s.artifact_id = x.id) OR (s.kind = 'chat' AND s.session_id = x.sid))
        ORDER BY x.kind, x.id, (s.kind = x.skind) DESC, (s.mode = x.smode) DESC, s.created_at DESC, s.id DESC`,
      [
        received.map((x: Record<string, unknown>) => x.kind), received.map((x: Record<string, unknown>) => x.id), received.map((x: Record<string, unknown>) => x.session_id ?? null),
        received.map((x: Record<string, unknown>) => SHARE_OF[String(x.access)]?.kind ?? 'artifact'), received.map((x: Record<string, unknown>) => SHARE_OF[String(x.access)]?.mode ?? 'live'),
      ]
    )
    for (const x of s.rows) via.set(`${x.kind}:${x.id}`, { token: String(x.token), mode: x.mode, owner: String(x.created_by) })
  }
  return {
    items: rows.map((x: Record<string, unknown>) => {
      const access = String(x.access) as ArtifactAccess
      const own = access === 'owner' || access === 'project'
      const sh = via.get(`${x.kind}:${x.id}`)
      return {
        kind: x.kind as ArtifactKind,
        id: String(x.id),
        title: String(x.title ?? ''),
        updatedAt: String(x.ts).replace(/\.(\d{3})\d*Z$/, '.$1Z'),
        updatedBy: (x.updated_by as string | null) ?? null,
        // an owner or a project member opens the chat; a recipient has none of her own, only the share
        sessionId: own && x.session_id != null ? String(x.session_id) : null,
        projectId: access === 'project' && x.project_id != null ? String(x.project_id) : null,
        share: own || !sh ? null : { token: sh.token, mode: sh.mode, myRole: ROLE_OF_ACCESS(access) },
        // the owner is the creator of the source chat (D83), not the author of the artifact; a received item is never hers to delete
        readOnly: own ? x.chat_owner !== email : true,
        owner: own ? String(x.chat_owner) : (sh?.owner ?? ''),
        access,
        versionNo: Number(x.version_no),
        versionCount: Number(x.version_count),
        phase: String(x.phase) as ArtifactPhase,
        ...(Array.isArray(x.shared_nos) ? { sharedVersionNos: (x.shared_nos as unknown[]).map(Number) } : {}),
      }
    }),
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

/** `templateKey`: the caller's design-system key (deckTemplateKey), so a DS edit changes every thumbnail URL. Thumbnails are attached here, on the same transaction as the page. */
export function listArtifacts(email: Ident, token: Ident, query: Parameters<typeof listArtifactsTx>[2], opts: { templateKey?: string; flag?: string | undefined } = {}) {
  return withTx(email, token, async (c: DbClient) => {
    const page = await listArtifactsTx(c, email, query)
    if (email) await attachThumbnailUrls(c, email, page.items as ThumbItem[], { templateKey: opts.templateKey, flag: 'flag' in opts ? opts.flag : thumbnailFlag() })
    return page
  })
}

export function countChatSnapshots(email: Ident, token: Ident, kind: ArtifactKind, id: unknown): Promise<number | null> {
  return withTx(email, token, (c: DbClient) => countChatSnapshotsTx(c, email, kind, id))
}

export function deleteArtifact(email: Ident, token: Ident, kind: ArtifactKind, id: unknown): Promise<DeleteResult> {
  return withTx(email, token, (c: DbClient) => deleteArtifactTx(c, email, kind, id))
}
