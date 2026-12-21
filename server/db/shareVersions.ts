// The database half of a `versions` share (versioning-v5, design-versioning.md §3.3, §4.5, §12 deltas m-p): a snapshot share whose manifest is v2 and whose
// `share_versions` rows point at the sealed versions it lists (migration 0036). Everything here takes a client inside a caller's withTx, so row-level security
// decides what is visible:
//   - the SHARER fills the set in the share's own transaction (aipsv_insert: created_at = now(), sealed versions of THIS artifact, readable to her);
//   - a RECIPIENT of a valid share reads exactly those rows (aipsv_read, aipv_share_read through aip_my_shared_version_ids), never the head.
// A share's version set never changes after its transaction. The module does not import ./shares.ts (which imports it).
import { artifactReadSql } from '../domains/artifacts/artifactAccess.ts'
import { LEASE_TABLE } from '../domains/artifacts/artifactLease.ts'
import { SHARE_VERSIONS_MAX } from '../../shared/artifactVersions.ts'
import type { ArtifactVersion, ArtifactVersionMeta, VersionedKind } from '../../shared/artifactVersions.ts'
import { sealLegacyTx } from './artifactVersionsApi.ts'
import { metaOf } from './artifactVersions.ts'
import type { DbClient } from './pool.ts'

/** The snapshot a `versions` share stores: no content, only the marker that its versions are in share_versions. aip_share_access reads `v` = 2. */
export const VERSIONS_MANIFEST = Object.freeze({ v: 2, versions: 'ref' })
export const VERSIONS_MANIFEST_BYTES = Buffer.byteLength(JSON.stringify(VERSIONS_MANIFEST))

type Row = Record<string, any> // any: a pg row

export type VersionsShareRefusal = { ok: false; status: number; error: string; extra?: Record<string, unknown> }
export type PreparedVersionsShare = { ok: true; versionIds: string[] } | VersionsShareRefusal
/**
 * A refusal found AFTER the legacy v1 write. withTx commits whatever its callback resolves, so such a refusal must be THROWN (the transaction rolls back, the v1
 * bump with it) and turned back into the same 4xx body by the caller (createShare). Never return a refusal value once a write has happened.
 */
export class VersionsShareAbort extends Error {
  readonly refusal: VersionsShareRefusal
  constructor(refusal: VersionsShareRefusal) {
    super(refusal.error)
    this.name = 'VersionsShareAbort'
    this.refusal = refusal
  }
}

const refuse = (status: number, error: string, extra?: Record<string, unknown>): VersionsShareRefusal => (extra ? { ok: false, status, error, extra } : { ok: false, status, error })

/**
 * Before the share row is written: the selection is valid (1..20 distinct positive integers, all SEALED versions of this artifact), and a legacy head gets its v1
 * row. The legacy write comes LAST, after the checks that need no write, so a refusal never leaves it behind. `base` is the revision the sharer saw (null = none).
 * Refusals: 404 source_not_found, 403 artifact_read_only, 409 <kind>_conflict {revision}, 409 <kind>_busy {phase, retryAfterMs}, 400 share_versions_invalid.
 */
export async function prepareVersionsShare(c: DbClient, email: string, kind: VersionedKind, id: string, versionNos: readonly number[], base: number | null): Promise<PreparedVersionsShare> {
  const invalid = refuse(400, 'share_versions_invalid')
  const nos = [...versionNos]
  if (nos.length < 1 || nos.length > SHARE_VERSIONS_MAX || !nos.every((n) => Number.isInteger(n) && n >= 1 && n <= 999_999_999) || new Set(nos).size !== nos.length) return invalid
  const head = await c.query(`SELECT d.version_no FROM ${LEASE_TABLE[kind]} d WHERE d.id = $1 AND ${artifactReadSql('d', '$2', kind)}`, [id, email])
  if (!head.rows.length) return refuse(404, 'source_not_found')
  const legacy = Number(head.rows[0].version_no) === 0
  // a legacy row has exactly one version to choose: the v1 the share is about to write
  if (legacy && !(nos.length === 1 && nos[0] === 1)) return invalid
  let wrote = false
  if (legacy) {
    const sealed = await sealLegacyTx(c, email, kind, id, base)
    if (!sealed.ok) {
      switch (sealed.reason) {
        case 'not_found': return refuse(404, 'source_not_found')
        case 'read_only': return refuse(403, 'artifact_read_only')
        case 'conflict': return refuse(409, `${kind}_conflict`, { revision: sealed.revision })
        case 'busy': return refuse(409, `${kind}_busy`, { phase: sealed.phase, retryAfterMs: sealed.retryAfterMs })
        default: return refuse(404, 'source_not_found')
      }
    }
    wrote = sealed.created
  }
  const r = await c.query(
    `SELECT v.id FROM ai_prism.artifact_versions v WHERE v.artifact_kind = $1 AND v.artifact_id = $2 AND v.version_no = ANY($3::int[]) AND v.sealed_at IS NOT NULL ORDER BY v.version_no`,
    [kind, id, nos]
  )
  if (r.rows.length !== nos.length) {
    // the v1 row the head bump should have produced is missing (or a version vanished): undo the bump by aborting, never by returning
    if (wrote) throw new VersionsShareAbort(invalid)
    return invalid
  }
  return { ok: true, versionIds: r.rows.map((x: Row) => String(x.id)) }
}

/** Writes the share's version set. Only inside the transaction that inserted the share (aipsv_insert), by the sharer, for sealed versions of the share's artifact. */
export async function attachShareVersions(c: DbClient, shareId: string, versionIds: readonly string[]): Promise<void> {
  if (!versionIds.length) return
  await c.query(`INSERT INTO ai_prism.share_versions (share_id, version_id) SELECT $1, unnest($2::bigint[])`, [shareId, versionIds])
}

/** The versions a share lists, newest first, metadata only. Empty for a share the caller cannot read (revoked, expired, a stranger's). */
export async function listSharedVersions(c: DbClient, shareId: string): Promise<ArtifactVersionMeta[]> {
  const r = await c.query(
    `SELECT v.version_no, v.title, v.source, v.created_by, v.created_at, v.sealed_at, v.review, v.base_version_no, v.content_bytes
       FROM ai_prism.share_versions sv JOIN ai_prism.artifact_versions v ON v.id = sv.version_id
      WHERE sv.share_id = $1 AND v.sealed_at IS NOT NULL ORDER BY v.version_no DESC`,
    [shareId]
  )
  return r.rows.map(metaOf)
}

/** One LISTED version with its content; null for any other number (unlisted, the head's, missing) and for a share the caller cannot read: one answer for all. */
export async function getSharedVersion(c: DbClient, shareId: string, versionNo: number): Promise<ArtifactVersion | null> {
  if (!Number.isInteger(versionNo) || versionNo < 1) return null
  const r = await c.query(
    `SELECT v.version_no, v.title, v.source, v.created_by, v.created_at, v.sealed_at, v.review, v.base_version_no, v.content_bytes, v.content, v.artifact_kind, v.artifact_id
       FROM ai_prism.share_versions sv JOIN ai_prism.artifact_versions v ON v.id = sv.version_id
      WHERE sv.share_id = $1 AND v.version_no = $2 AND v.sealed_at IS NOT NULL`,
    [shareId, versionNo]
  )
  const x = r.rows[0] as Row | undefined
  if (!x) return null
  return { ...metaOf(x), kind: x.artifact_kind as VersionedKind, artifactId: String(x.artifact_id), content: x.content }
}
