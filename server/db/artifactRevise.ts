// A chat edit of an artifact, inside the answer's transaction (versioning-v2, design-versioning.md §4.1): the answer's deck / spreadsheet / document block
// that names `of` is vN+1 of THAT row, not a second artifact (item 19). Written as the caller, by the same statements the head triggers version:
//
//   1. an unsaved draft (head_dirty: autosaved edits no version holds yet) is sealed FIRST as its own version (`draft_seal`, a bump with the content
//      unchanged), so nothing the user typed is ever lost under the edit;
//   2. the edit is the next bump (`chat_edit`): a legacy row (version_no 0) goes 0 -> 2 (v1 `legacy` from what it was, v2 the edit).
//
// The row must be the caller's to WRITE (the same artifactWriteSql as a studio save) and belong to THIS chat: an id from another chat, a stranger's, or one
// that is gone is not revised. The lock: the turn passes the lease it holds (the one writer the head trigger lets through a live lease). With no lease,
// or one that is lost, a row someone else holds is refused by the trigger (55006) and a row whose claim moved on matches nothing: either way this returns
// null and rolls back to its savepoint, and the caller inserts the block as a NEW artifact instead. Nothing the model wrote is lost, and an edit never
// overwrites another edit.
//
// Every statement is scoped by owner (artifactWriteSql in the WHERE) and runs under withTx's RLS identity. Pure database work: no gateway, no SSE.
import { artifactWriteSql } from '../artifactAccess.ts'
import { withLeaseWrite } from '../artifactLease.ts'
import { isLeaseBusy } from '../lib/artifactBusy.ts'
import type { DbClient } from './pool.ts'
import type { VersionedKind } from '../../shared/artifactVersions.ts'

const TABLE: Record<VersionedKind, string> = { deck: 'chat_decks', spreadsheet: 'chat_spreadsheets', document: 'chat_documents' }

/** The content columns of a block, by kind, as the studio writes them. */
export interface RevisedContent {
  title: unknown
  deck?: { slides: unknown; meta: unknown }
  spreadsheet?: { spec: unknown }
  document?: { markdown: unknown }
}

/** SET clause and its parameters (numbered from `n`) for the content of `kind`. */
function contentSet(kind: VersionedKind, content: RevisedContent, n: number): { sets: string; params: unknown[] } {
  if (kind === 'deck') {
    return { sets: `title = $${n}, slides = $${n + 1}::jsonb, meta = $${n + 2}::jsonb`, params: [content.title, JSON.stringify(content.deck?.slides ?? []), JSON.stringify(content.deck?.meta || {})] }
  }
  if (kind === 'spreadsheet') return { sets: `title = $${n}, spec = $${n + 1}::jsonb`, params: [content.title, JSON.stringify(content.spreadsheet?.spec || {})] }
  return { sets: `title = $${n}, markdown = $${n + 1}`, params: [content.title, content.document?.markdown || ''] }
}

/**
 * Revises artifact `id` of `kind` in chat `sessionId` as `userEmail`. Returns the version it became, or null when it could not be revised (not the caller's to
 * write, another chat's, gone, held by another edit, or the lease is lost): the caller then inserts a new artifact.
 */
export async function reviseOwnedArtifact(
  c: DbClient,
  userEmail: string,
  sessionId: unknown,
  kind: VersionedKind,
  id: string,
  content: RevisedContent,
  lease: { claim: string } | null
): Promise<{ versionNo: number } | null> {
  const table = TABLE[kind]
  const own = `id = $1 AND session_id = $2 AND ${artifactWriteSql(table, '$3', kind)}`
  const fence = lease ? ' AND tweak_claim = $4::uuid' : ''
  const fenceParams = lease ? [lease.claim] : []
  await c.query('SAVEPOINT revise_artifact')
  try {
    const head = await c.query(`SELECT head_dirty FROM ${table} WHERE ${own}${fence} FOR UPDATE`, [id, sessionId, userEmail, ...fenceParams])
    if (!head.rows.length) {
      await c.query('ROLLBACK TO SAVEPOINT revise_artifact')
      return null
    }
    if (head.rows[0].head_dirty === true) {
      // seal what the user left unsaved as its own version, content untouched; the phase goes back to idle so the seal is a sealed row, not an open one
      await withLeaseWrite(c, lease, 'draft_seal')
      await c.query(`UPDATE ${table} SET version_no = version_no + 1, version_phase = 'idle' WHERE ${own}${fence}`, [id, sessionId, userEmail, ...fenceParams])
    }
    await withLeaseWrite(c, lease, 'chat_edit')
    const set = contentSet(kind, content, 4 + fenceParams.length)
    const r = await c.query(
      `UPDATE ${table} SET ${set.sets}, revision = revision + 1, updated_at = NOW(), updated_by = $3, version_phase = 'idle',
              version_no = CASE WHEN version_no = 0 THEN 2 ELSE version_no + 1 END
        WHERE ${own}${fence} RETURNING version_no`,
      [id, sessionId, userEmail, ...fenceParams, ...set.params]
    )
    if (!r.rows.length) {
      await c.query('ROLLBACK TO SAVEPOINT revise_artifact')
      return null
    }
    await c.query('RELEASE SAVEPOINT revise_artifact')
    return { versionNo: Number(r.rows[0].version_no) }
  } catch (e) {
    // the head trigger's lock (55006): another edit holds the row and this turn does not hold the lease. Anything else is a real failure.
    if (!isLeaseBusy(e)) throw e
    await c.query('ROLLBACK TO SAVEPOINT revise_artifact')
    return null
  }
}
