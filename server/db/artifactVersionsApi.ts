// The database half of the versions API (versioning-v3, design-versioning.md §4.7, §4.9, §12 deltas c, e, g): the two WRITES, and the withTx wrappers the
// routes call. The reads (state, list, one version) live in ./artifactVersions.ts.
//
// The writes follow the V2 ruling (review/versioning-v2-arch.md, "What the V3 brief must now say"):
//   - Save version and Restore write vN+1 of the SAME artifact id, or they refuse. Nothing here inserts a head row: there is no INSERT statement in this
//     file, so a version write can never create an artifact (the invariant of delta e; fork stays the explicit share action).
//   - They hold NO lease. Each is ONE transaction: seal the draft if the head is dirty (source draft_seal), then bump (source restore). A live lease held by
//     someone else refuses the write BEFORE it is tried (`busy`, with the phase and the time left); the head trigger's 55006 stays the backstop for a lease
//     taken in between, and the route maps it to the same 409.
//   - Every statement repeats the WRITE rule (artifactWriteSql) in its WHERE and the base revision (If-Match): a stranger and a missing artifact are the same
//     `not_found`; a reader who may not write is `read_only`; a stale base is `conflict` (with the current revision, never the content).
//   - The history is never rewritten: only INSERTs into artifact_versions by the head trigger, which this module only provokes by bumping `version_no`.
import { artifactReadSql, artifactWriteSql } from '../domains/artifacts/artifactAccess.ts'
import { LEASE_TABLE, readArtifactBusy, withLeaseWrite } from '../domains/artifacts/artifactLease.ts'
import { sessionPostSql } from '../ownerScopedWrites.ts'
import { withTx } from './pool.ts'
import type { DbClient, Ident } from './pool.ts'
import { getArtifactState, getArtifactVersion, listArtifactVersionMetas } from './artifactVersions.ts'
import type { ArtifactPhase, ArtifactState, ArtifactVersion, ArtifactVersionsPage, VersionedKind } from '../../shared/artifactVersions.ts'

type Row = Record<string, any> // any: a pg row

export type VersionWriteResult =
  | { ok: true; versionNo: number; revision: number; created: boolean }
  | { ok: false; reason: 'not_found' | 'read_only' | 'version_not_found' }
  | { ok: false; reason: 'conflict'; revision: number }
  | { ok: false; reason: 'busy'; phase: Exclude<ArtifactPhase, 'idle'>; retryAfterMs: number }

/** A write only matches an artifact no live lease holds: a version write never steals or clears someone's lease. */
const NO_LIVE_LEASE_SQL = '(tweak_claim_until IS NULL OR tweak_claim_until <= now())'

/** The head as a writer sees it: readable, writable?, its revision, version, draft flag and lease. null = missing or not readable (one answer). */
async function readHead(c: DbClient, email: string, kind: VersionedKind, id: string): Promise<Row | null> {
  const table = LEASE_TABLE[kind]
  const r = await c.query(
    `SELECT d.revision, d.version_no, d.head_dirty, d.version_phase,
            (d.tweak_claim IS NOT NULL AND d.tweak_claim_until > now()) AS live,
            GREATEST(1, CEIL(EXTRACT(EPOCH FROM (d.tweak_claim_until - now())) * 1000))::int AS retry_ms,
            ${artifactWriteSql('d', '$2', kind)} AS can_write
       FROM ${table} d WHERE d.id = $1 AND ${artifactReadSql('d', '$2', kind)}`,
    [id, email]
  )
  return (r.rows[0] as Row | undefined) ?? null
}

/** Why the caller may not write now (null = she may): missing, read-only, a stale base, or a live lease. Conflict is checked before busy, as the save routes do. */
function refusal(h: Row | null, base: number): Exclude<VersionWriteResult, { ok: true }> | null {
  if (!h) return { ok: false, reason: 'not_found' }
  if (h.can_write !== true) return { ok: false, reason: 'read_only' }
  if (Number(h.revision) !== base) return { ok: false, reason: 'conflict', revision: Number(h.revision) }
  if (h.live === true) return { ok: false, reason: 'busy', phase: h.version_phase === 'reviewing' ? 'reviewing' : 'generating', retryAfterMs: Number(h.retry_ms) || 1 }
  return null
}

/** The chat of the artifact is touched (the retention sweep re-checks it), as every artifact write does; only when the caller may post there. */
async function touchChat(c: DbClient, email: string, kind: VersionedKind, id: string) {
  const table = LEASE_TABLE[kind]
  await c.query(
    `UPDATE chat_sessions SET updated_at = NOW()
      WHERE id = (SELECT a.session_id FROM ${table} a WHERE a.id = $1 AND ${artifactWriteSql('a', '$2', kind)}) AND ${sessionPostSql('chat_sessions', '$2')}`,
    [id, email]
  )
}

/** One UPDATE of the head at `base`, bumping the version (and optionally setting content). null = it matched no row (the artifact moved: the caller classifies again). */
async function bumpHead(c: DbClient, email: string, kind: VersionedKind, id: string, base: number, sets: string, setParams: unknown[], bumpSql: string) {
  const table = LEASE_TABLE[kind]
  const params = [...setParams, id, email, base]
  const n = setParams.length
  const r = await c.query(
    `UPDATE ${table} SET ${sets}${sets ? ', ' : ''}${bumpSql}, revision = revision + 1, updated_at = NOW(), updated_by = $${n + 2}, tweak_claim = NULL, tweak_claim_until = NULL
      WHERE id = $${n + 1} AND ${artifactWriteSql(table, `$${n + 2}`, kind)} AND revision = $${n + 3} AND ${NO_LIVE_LEASE_SQL}
      RETURNING version_no, revision`,
    params
  )
  return (r.rows[0] as Row | undefined) ?? null
}

/** After a lost write: say why from the row as it is now (so a race answers conflict, busy or not_found, never a bare failure). */
async function why(c: DbClient, email: string, kind: VersionedKind, id: string, base: number): Promise<Exclude<VersionWriteResult, { ok: true }>> {
  const r = refusal(await readHead(c, email, kind, id), base)
  return r ?? { ok: false, reason: 'conflict', revision: base }
}

/**
 * "Save version" (`POST …/versions`, If-Match): the autosaved draft becomes its own version, vN+1 (`draft_seal`). The content is not touched. With no draft there
 * is nothing to seal and nothing is written: the answer is the head's current version and revision with `created: false` (the studio disables the button then; a second click is harmless).
 */
export async function sealDraftTx(c: DbClient, email: string, kind: VersionedKind, id: string, base: number): Promise<VersionWriteResult> {
  const h = await readHead(c, email, kind, id)
  const no = refusal(h, base)
  if (no) return no
  if (h!.head_dirty !== true) return { ok: true, versionNo: Math.max(Number(h!.version_no), 1), revision: Number(h!.revision), created: false }
  await touchChat(c, email, kind, id)
  await withLeaseWrite(c, null, 'draft_seal')
  const done = await bumpHead(c, email, kind, id, base, '', [], 'version_no = CASE WHEN version_no = 0 THEN 1 ELSE version_no + 1 END')
  return done ? { ok: true, versionNo: Number(done.version_no), revision: Number(done.revision), created: true } : why(c, email, kind, id, base)
}

/**
 * A LEGACY head (version_no 0, a row that predates versioning) has no version row: the history shows a synthetic v1. A `versions` share needs the real row, so the
 * share's own transaction seals it (versioning-v5): version_no 0 → 1 with the content unchanged, which the head trigger answers with v1 `legacy`. It is a write like
 * any other, with the same refusals in the same order: not_found, read_only, conflict (`base` is the revision the caller saw; null = no claim about it), busy.
 * Any other head is left alone (`created: false`): sharing sealed versions writes nothing. The chat is touched only when a row was written.
 */
export async function sealLegacyTx(c: DbClient, email: string, kind: VersionedKind, id: string, base: number | null): Promise<VersionWriteResult> {
  const h = await readHead(c, email, kind, id)
  if (!h) return { ok: false, reason: 'not_found' }
  if (Number(h.version_no) !== 0) return { ok: true, versionNo: Number(h.version_no), revision: Number(h.revision), created: false }
  const no = refusal(h, base ?? Number(h.revision))
  if (no) return no
  await touchChat(c, email, kind, id)
  await withLeaseWrite(c, null, 'legacy')
  const rev = base ?? Number(h.revision)
  const done = await bumpHead(c, email, kind, id, rev, '', [], 'version_no = 1')
  return done ? { ok: true, versionNo: Number(done.version_no), revision: Number(done.revision), created: true } : why(c, email, kind, id, rev)
}

/** The columns a version's content goes back into, and the parameters (after `title`, $1). Defensive about the shape: a version is trigger-written, but never trusted. */
function contentSets(kind: VersionedKind, v: ArtifactVersion): { sets: string; params: unknown[] } {
  const c = (v.content && typeof v.content === 'object' ? v.content : {}) as Record<string, unknown>
  if (kind === 'deck') return { sets: 'title = $1, slides = $2::jsonb, meta = $3::jsonb', params: [v.title, JSON.stringify(Array.isArray(c.slides) ? c.slides : []), JSON.stringify(c.meta && typeof c.meta === 'object' && !Array.isArray(c.meta) ? c.meta : {})] }
  if (kind === 'spreadsheet') return { sets: 'title = $1, spec = $2::jsonb', params: [v.title, JSON.stringify(c.spec && typeof c.spec === 'object' ? c.spec : {})] }
  return { sets: 'title = $1, markdown = $2', params: [v.title, typeof c.markdown === 'string' ? c.markdown : ''] }
}

/**
 * Restore (`POST …/versions/:n/restore`, If-Match): vN+1 gets the content of vK (`restore`), on the same artifact. A dirty draft is sealed first (`draft_seal`) in the
 * same transaction, so an autosave is never lost by a restore. A legacy head (version_no 0) goes 0 → 2 (v1 `legacy` sealed from what it was, v2 the restore).
 * Restoring the head's own version still writes a version: the history only ever grows.
 */
export async function restoreVersionTx(c: DbClient, email: string, kind: VersionedKind, id: string, versionNo: number, base: number): Promise<VersionWriteResult> {
  const h = await readHead(c, email, kind, id)
  const no = refusal(h, base)
  if (no) return no
  const v = await getArtifactVersion(c, email, kind, id, versionNo)
  if (!v) return { ok: false, reason: 'version_not_found' }
  await touchChat(c, email, kind, id)
  let revision = base
  if (h!.head_dirty === true) {
    await withLeaseWrite(c, null, 'draft_seal')
    const sealed = await bumpHead(c, email, kind, id, revision, '', [], 'version_no = CASE WHEN version_no = 0 THEN 1 ELSE version_no + 1 END')
    if (!sealed) return why(c, email, kind, id, base)
    revision = Number(sealed.revision)
  }
  await withLeaseWrite(c, null, 'restore')
  const { sets, params } = contentSets(kind, v)
  const done = await bumpHead(c, email, kind, id, revision, sets, params, 'version_no = CASE WHEN version_no = 0 THEN 2 ELSE version_no + 1 END')
  return done ? { ok: true, versionNo: Number(done.version_no), revision: Number(done.revision), created: true } : why(c, email, kind, id, revision)
}

// ---- what the routes call (each runs under withTx: the identity and RLS) ------------------------------------------------------------------------------------

/** GET …/state: the cheap state; while a lease is live it also carries `retryAfterMs`, read under the caller's RLS (readArtifactBusy). Never the lease token. */
export async function getState(email: Ident, token: Ident, kind: VersionedKind, id: string): Promise<ArtifactState | null> {
  const e = String(email ?? '')
  const s = await withTx(email, token, (c: DbClient) => getArtifactState(c, e, kind, id))
  if (!s || s.phase === 'idle') return s
  const busy = await readArtifactBusy(e, token, kind, id)
  return busy ? { ...s, retryAfterMs: busy.retryAfterMs } : s
}
export const listVersions = (email: Ident, token: Ident, kind: VersionedKind, id: string, o: { cursor?: string | null } = {}): Promise<ArtifactVersionsPage | null> =>
  withTx(email, token, (c: DbClient) => listArtifactVersionMetas(c, String(email ?? ''), kind, id, o))
export const getVersion = (email: Ident, token: Ident, kind: VersionedKind, id: string, versionNo: number): Promise<ArtifactVersion | null> =>
  withTx(email, token, (c: DbClient) => getArtifactVersion(c, String(email ?? ''), kind, id, versionNo))
export const sealDraft = (email: Ident, token: Ident, kind: VersionedKind, id: string, base: number): Promise<VersionWriteResult> =>
  withTx(email, token, (c: DbClient) => sealDraftTx(c, String(email ?? ''), kind, id, base))
export const restoreVersion = (email: Ident, token: Ident, kind: VersionedKind, id: string, versionNo: number, base: number): Promise<VersionWriteResult> =>
  withTx(email, token, (c: DbClient) => restoreVersionTx(c, String(email ?? ''), kind, id, versionNo, base))
