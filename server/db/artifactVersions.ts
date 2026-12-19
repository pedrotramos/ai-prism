// Read helpers for the version history (design-versioning.md §4.7); the routes of versioning-v3 sit on them. They run inside a caller's withTx (so RLS
// applies) and repeat the read rule in the WHERE (artifactReadSql): the answer for "missing" and "not yours" is the same null, so an id never confirms
// that an artifact exists. Metadata helpers never select `content`.
//
// A LEGACY head (version_no 0, every row that predates migration 0036) has no version row: the history presents it as a synthetic v1 built from the head,
// and the first versioned write seals it for real (the head trigger).
import { artifactReadSql } from '../domains/artifacts/artifactAccess.ts'
import { LEASE_TABLE } from '../domains/artifacts/artifactLease.ts'
import type { DbClient } from './pool.ts'
import { VERSIONS_PAGE_SIZE } from '../../shared/artifactVersions.ts'
import type { ArtifactPhase, ArtifactState, ArtifactVersion, ArtifactVersionMeta, ArtifactVersionsPage, VersionSource, VersionedKind, VersionReview } from '../../shared/artifactVersions.ts'

type Row = Record<string, any> // any: a pg row

const iso = (v: unknown): string => (v instanceof Date ? v.toISOString() : String(v))
const phaseOf = (r: Row): ArtifactPhase => (r.live === true ? (r.version_phase === 'reviewing' ? 'reviewing' : 'generating') : 'idle')

/** The head of an artifact the caller may read, with the effective phase (a lapsed lease reads as idle); null when missing or not readable. */
async function readHead(c: DbClient, email: string, kind: VersionedKind, id: string) {
  const table = LEASE_TABLE[kind]
  const r = await c.query(
    `SELECT d.id, d.title, d.user_email, d.created_at, d.updated_at, d.version_no, d.head_dirty, d.revision, d.version_phase, d.tweak_claim_until, d.superseded_by,
            (d.tweak_claim IS NOT NULL AND d.tweak_claim_until > now()) AS live, octet_length(ai_prism.aipv_body($3, to_jsonb(d))::text) AS body_bytes
       FROM ${table} d WHERE d.id = $1 AND ${artifactReadSql('d', '$2', kind)}`,
    [id, email, kind]
  )
  return (r.rows[0] as Row | undefined) ?? null
}

export const metaOf = (r: Row): ArtifactVersionMeta => ({
  versionNo: Number(r.version_no),
  title: String(r.title),
  source: r.source as VersionSource,
  createdBy: String(r.created_by),
  createdAt: iso(r.created_at),
  sealed: r.sealed_at != null,
  review: r.review as VersionReview,
  baseVersionNo: r.base_version_no == null ? null : Number(r.base_version_no),
  bytes: Number(r.content_bytes),
})

/** The cheap state of an artifact (polled while it is locked): the phase, when the lease lapses, the head's version, revision and draft flag. */
export async function getArtifactState(c: DbClient, email: string, kind: VersionedKind, id: string): Promise<ArtifactState | null> {
  const h = await readHead(c, email, kind, id)
  if (!h) return null
  const phase = phaseOf(h)
  const state: ArtifactState = { phase, phaseUntil: phase === 'idle' || !h.tweak_claim_until ? null : iso(h.tweak_claim_until), versionNo: Math.max(Number(h.version_no), 1), revision: Number(h.revision), draft: h.head_dirty === true }
  // a legacy copy replaced by a newer artifact (migration 0036, set by the backfill): name the successor only to a caller who can READ it (design delta m), so an id
  // the caller cannot reach is never confirmed to exist. The same read rule as every route; no successor row (deleted) reads as none.
  if (h.superseded_by != null) {
    const next = await c.query(`SELECT d.id FROM ${LEASE_TABLE[kind]} d WHERE d.id = $1 AND ${artifactReadSql('d', '$2', kind)}`, [String(h.superseded_by), email])
    if (next.rows.length) state.supersededBy = String(next.rows[0].id)
  }
  return state
}

/** One page of the SEALED versions, newest first (an open version is not listed until it is sealed). `cursor` is the last version number of the previous page. */
export async function listArtifactVersionMetas(
  c: DbClient,
  email: string,
  kind: VersionedKind,
  id: string,
  { cursor = null, limit = VERSIONS_PAGE_SIZE }: { cursor?: string | null; limit?: number } = {}
): Promise<ArtifactVersionsPage | null> {
  const h = await readHead(c, email, kind, id)
  if (!h) return null
  const base = { draft: h.head_dirty === true, phase: phaseOf(h) }
  if (Number(h.version_no) === 0) {
    // legacy: a synthetic v1 from the head (there is no row yet), never paged
    if (cursor != null) return { items: [], ...base, nextCursor: null }
    const item: ArtifactVersionMeta = {
      versionNo: 1, title: String(h.title), source: 'legacy', createdBy: String(h.user_email), createdAt: iso(h.created_at),
      sealed: true, review: 'none', baseVersionNo: null, bytes: Number(h.body_bytes),
    }
    return { items: [item], ...base, nextCursor: null }
  }
  const take = Math.min(Math.max(Math.trunc(limit) || VERSIONS_PAGE_SIZE, 1), VERSIONS_PAGE_SIZE)
  const before = cursor != null && /^\d{1,9}$/.test(cursor) ? Number(cursor) : null
  const r = await c.query(
    `SELECT v.version_no, v.title, v.source, v.created_by, v.created_at, v.sealed_at, v.review, v.base_version_no, v.content_bytes
       FROM ai_prism.artifact_versions v
      WHERE v.artifact_kind = $1 AND v.artifact_id = $2 AND v.sealed_at IS NOT NULL AND ($3::int IS NULL OR v.version_no < $3::int)
      ORDER BY v.version_no DESC LIMIT $4`,
    [kind, id, before, take + 1]
  )
  const page = r.rows.slice(0, take).map(metaOf)
  return { items: page, ...base, nextCursor: r.rows.length > take ? String(page[page.length - 1]!.versionNo) : null }
}

/** One sealed version with its content. null = missing, still open, of another artifact, or not readable (all the same answer). */
export async function getArtifactVersion(c: DbClient, email: string, kind: VersionedKind, id: string, versionNo: number): Promise<ArtifactVersion | null> {
  if (!Number.isInteger(versionNo) || versionNo < 1) return null
  const table = LEASE_TABLE[kind]
  const h = await readHead(c, email, kind, id)
  if (!h) return null
  if (Number(h.version_no) === 0) {
    if (versionNo !== 1) return null
    const r = await c.query(`SELECT ai_prism.aipv_body($3, to_jsonb(d)) AS content FROM ${table} d WHERE d.id = $1 AND ${artifactReadSql('d', '$2', kind)}`, [id, email, kind])
    if (!r.rows.length) return null
    return { kind, artifactId: id, versionNo: 1, title: String(h.title), source: 'legacy', createdBy: String(h.user_email), createdAt: iso(h.created_at), sealed: true, review: 'none', baseVersionNo: null, bytes: Number(h.body_bytes), content: r.rows[0].content }
  }
  const r = await c.query(
    `SELECT v.version_no, v.title, v.source, v.created_by, v.created_at, v.sealed_at, v.review, v.base_version_no, v.content_bytes, v.content
       FROM ai_prism.artifact_versions v WHERE v.artifact_kind = $1 AND v.artifact_id = $2 AND v.version_no = $3 AND v.sealed_at IS NOT NULL`,
    [kind, id, versionNo]
  )
  if (!r.rows.length) return null
  return { ...metaOf(r.rows[0]), kind, artifactId: id, content: r.rows[0].content }
}
