// Helpers shared by the server/db/<feature>.ts files cut out of server/db.ts (RS-9).
import { sessionPostSql } from '../ownerScopedWrites.ts'
import { artifactWriteSql, liveSharedArtifactSql } from '../domains/artifacts/artifactAccess.ts'
import { claimArtifact, releaseArtifact, withLeaseWrite } from '../domains/artifacts/artifactLease.ts'
import type { VersionedKind } from '../../shared/artifactVersions.ts'
import type { ArtifactKind } from '../domains/artifacts/artifactAccess.ts'
import { withTx } from './pool.ts'
import type { DbClient, Ident } from './pool.ts'

export type Id = unknown // ids reach here as strings, numbers or untyped route params
// any: a row of an ad-hoc query; each shaper reads its named columns
export type Row = Record<string, any>

// branch: her own personal chat (whoever created the artifact in it), a project chat she belongs to, a
// chat shared with her LIVE. The artifact branch: the artifact itself is shared with her LIVE, with no
// join to chat_sessions (an artifact-only recipient cannot read the chat row).
// `read_only` is true when she may read but not write it: another member's artifact in a project chat,
// or a live share at view. The routes answer a read-only caller with 403 artifact_read_only before any write.
export const readOnlyOf = (alias: string, kind: ArtifactKind) => `NOT ${artifactWriteSql(alias, '$2', kind)}`
/** 1 when the artifact is shared LIVE with somebody (any valid live share of its chat or of itself): a save then needs its base revision. */
export const liveSharedOf = (alias: string, kind: ArtifactKind) => liveSharedArtifactSql(alias, kind)

// A studio save is activity on the artifact's conversation (W2-5 retention).
// The session row is refreshed FIRST, then the artifact: the same lock order as
// the retention sweep (session row, then its children by cascade). So an edit
// that commits while the sweep waits has already moved the session's
// updated_at, which the sweep's DELETE re-checks on the row it deletes; and a
// sweep that got the session first deletes it before the edit writes anything
// (the edit then matches no row). Without it, the sweep could wait on the
// artifact row in its cascade and delete the just-committed edit (QA W2-5 r2).
export const KIND_OF_TABLE: Record<string, ArtifactKind> = { chat_decks: 'deck', chat_spreadsheets: 'spreadsheet', chat_documents: 'document', chat_images: 'image' }
export function touchSessionOfArtifact(table: string): string {
  // the chat of an artifact the caller may WRITE, touched when she may also post to the chat (an artifact-only editor has no chat: nothing to touch)
  return `UPDATE chat_sessions SET updated_at = NOW()
           WHERE id = (SELECT a.session_id FROM ${table} a WHERE a.id = $1 AND ${artifactWriteSql('a', '$2', KIND_OF_TABLE[table] as ArtifactKind)}) AND ${sessionPostSql('chat_sessions', '$2')}`
}

/** A version-making write: vN+1, and a legacy row (version_no 0) goes 0 -> 2 (v1 `legacy` is sealed from what the row was, v2 is this write). */
export const VERSION_BUMP_SQL = 'version_no = CASE WHEN version_no = 0 THEN 2 ELSE version_no + 1 END'
/** A manual write only matches an artifact no live lease holds: it never overwrites an AI edit in flight and never clears its lease. */
export const NO_LIVE_LEASE_SQL = '(tweak_claim_until IS NULL OR tweak_claim_until <= now())'
/** What a client may name as the source of a committing save (the server never takes any other from a request). */
/** @public Re-exported by the old server/db.ts barrel (RS-15 keeps the type surface). */
export type StudioSource = 'studio_save' | 'studio_ai'
export interface StudioWriteOpts {
  /** a save that makes a version (Save, Accept); absent = an autosave: the head changes, no version is written */
  commit?: boolean
  source?: StudioSource
  /** the visual-review outcome the holder's committing write records on the version it makes (only a claim-fenced write may carry it) */
  review?: 'passed' | 'fixed' | 'incomplete'
}
/** Who is writing, for the head trigger: the holder (its claim) or a manual save (none); and the source a committing write records. */
export async function declareWrite(c: DbClient, claim: string | null, opts: StudioWriteOpts) {
  // an AI edit that writes IS the AI's version; a client may name only studio_save or studio_ai (anything else is studio_save)
  const source: StudioSource = claim != null || opts.source === 'studio_ai' ? 'studio_ai' : 'studio_save'
  await withLeaseWrite(c, claim != null ? { claim } : null, source)
  if (claim != null && opts.review) await c.query(`SELECT set_config('app.version_review', $1, true)`, [opts.review])
}

/**
 * The statements of updateDeckSlides, in order (exported for the retention race test).
 * The write bumps `revision` in the same UPDATE; with a `baseRevision` it only matches
 * that revision (N6), so a save from a stale copy matches no row. Without one (an old
 * client) it writes unconditionally and still bumps.
 *
 * The lease (versioning-v2): a write with a `claim` is the HOLDER's (an AI edit that wrote: fenced by its own token, it clears the lease and is a version,
 * `bump`); a write without one is a manual save and only matches a deck NO live lease holds (it never steals or clears someone's lease; the head trigger
 * refuses it too, 55006, as the backstop). `bump` makes the write a version (vN+1, a legacy row 0 -> 2); without it the save is an autosave: the head
 * changes and the trigger marks it a draft.
 */

/**
 * The write behind updateSpreadsheet / updateDocument (SH4): one conditional UPDATE that bumps `revision`,
 * records `updated_by = caller`, clears the AI-edit lease, and (with `baseRevision`) only matches that
 * revision, so a save from a stale copy matches no row. `claim` fences an AI edit's own write by its lease
 * token (same as decks, N6 QA r2).
 */
export function artifactEditSql(table: string, sets: string, setParams: unknown[], id: Id, userEmail: Ident, baseRevision: number | null, claim: string | null, bump = false): [string, unknown[]] {
  const params: unknown[] = [...setParams, id, userEmail]
  const idParam = '$' + (setParams.length + 1)
  const mailParam = '$' + (setParams.length + 2)
  let where = `id = ${idParam} AND ${artifactWriteSql(table, mailParam, KIND_OF_TABLE[table] as ArtifactKind)}`
  if (baseRevision != null) {
    params.push(baseRevision)
    where += ` AND revision = $${params.length}`
  }
  if (claim != null) {
    params.push(claim)
    where += ` AND tweak_claim = $${params.length}::uuid`
  } else {
    where += ` AND ${NO_LIVE_LEASE_SQL}` // a manual save never overwrites an edit in flight, nor clears its lease (versioning-v2)
  }
  return [
    `UPDATE ${table} SET ${sets}, revision = revision + 1, updated_at = NOW(), updated_by = ${mailParam}, tweak_claim = NULL, tweak_claim_until = NULL${bump ? ', ' + VERSION_BUMP_SQL : ''} WHERE ${where} RETURNING revision`,
    params,
  ]
}

export async function editArtifact(userEmail: Ident, userToken: Ident, table: string, sets: string, setParams: unknown[], id: Id, baseRevision: number | null, claim: string | null, opts: StudioWriteOpts = {}) {
  return withTx(userEmail, userToken, async (c: DbClient) => {
    await declareWrite(c, claim, opts) // the claim-fenced AI edit is the lease holder; a manual save holds nothing and is refused under a lease
    await c.query(touchSessionOfArtifact(table), [id, userEmail]) // see updateDeckSlides
    const [sql, params] = artifactEditSql(table, sets, setParams, id, userEmail, baseRevision, claim, claim != null || opts.commit === true)
    const r = await c.query(sql, params)
    return r.rows.length ? { revision: Number((r.rows[0] as Row).revision) } : null
  })
}



export async function claimArtifactTweak(userEmail: Ident, userToken: Ident, table: string, id: Id, baseRevision: number | null, seconds: number) {
  const got = await claimArtifact(String(userEmail), userToken, KIND_OF_TABLE[table] as VersionedKind, id, { baseRevision, phase: 'generating', seconds })
  return got && 'lease' in got ? { claim: got.lease.claim, revision: got.lease.revision } : null
}

export async function releaseArtifactTweak(userEmail: Ident, userToken: Ident, table: string, id: Id, claim: unknown) {
  await releaseArtifact({ email: String(userEmail), token: userToken, kind: KIND_OF_TABLE[table] as VersionedKind, id: String(id), claim: String(claim), revision: 0 })
}


