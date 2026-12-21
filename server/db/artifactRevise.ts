// A chat edit of an artifact, inside the answer's transaction (versioning-v2, design-versioning.md §4.1 and §12 deltas e-h): the answer's deck / spreadsheet /
// document block that names `of` is vN+1 of THAT row, or it is REFUSED. It is never a second artifact (item 19). Written as the caller, by the same
// statements the head triggers version:
//
//   1. an unsaved draft (head_dirty: autosaved edits no version holds yet) is sealed FIRST as its own version (`draft_seal`, a bump with the content
//      unchanged), so nothing the user typed is ever lost under the edit;
//   2. the edit is the next bump (`chat_edit`): a legacy row (version_no 0) goes 0 -> 2 (v1 `legacy` from what it was, v2 the edit). The FINAL write of an
//      artifact in the answer also clears the lease (the N6 convention: "the write cleared the lease"), so a studio save works the moment the commit returns.
//
// The row must be the caller's to WRITE (the same artifactWriteSql as a studio save) and belong to THIS chat. The lock: the turn passes the lease it holds (the
// one writer the head trigger lets through a live lease). When the edit cannot land (another holder has the row: the trigger's 55006, or the fence matched
// nothing because the claim moved; the caller may only read it; it is gone; it belongs to another chat) everything it did rolls back to its savepoint, the
// draft_seal included, and the row is classified under the caller's RLS: the result is `{ refused }`. The caller stores nothing for the block.
//
// Every statement is scoped by owner (artifactWriteSql / artifactReadSql in the WHERE) and runs under withTx's RLS identity. Pure database work: no gateway, no SSE.
import { artifactReadSql, artifactWriteSql } from '../domains/artifacts/artifactAccess.ts'
import { withLeaseWrite } from '../domains/artifacts/artifactLease.ts'
import { isLeaseBusy } from '../lib/artifactBusy.ts'
import type { RefusedEdit } from '../domains/artifacts/artifactRefusal.ts'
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
 * Why an edit of artifact `id` cannot land, read under the caller's RLS (and with her read rule repeated in the WHERE): a stranger's artifact is `gone`,
 * nothing about it is confirmed. In this order: not readable -> gone; another chat's -> other_chat; readable but not writable -> read_only; a live lease
 * -> busy, with the phase it shows and the time left; otherwise (the claim moved between the check and the write) busy with no detail.
 * `title` is the head title she can read. `sessionId` null skips the chat check (a caller with no chat in hand).
 */
export async function classifyRefusal(c: DbClient, email: string, kind: VersionedKind, id: string, sessionId: unknown): Promise<RefusedEdit> {
  const table = TABLE[kind]
  if (!/^\d{1,19}$/.test(String(id))) return { kind, id: String(id), reason: 'gone' }
  const r = await c.query(
    `SELECT a.session_id::text AS session_id, a.title, ${artifactWriteSql('a', '$2', kind)} AS writable,
            (a.tweak_claim IS NOT NULL AND a.tweak_claim_until > now()) AS live, a.version_phase,
            GREATEST(1, CEIL(EXTRACT(EPOCH FROM (a.tweak_claim_until - now())) * 1000))::int AS retry_ms
       FROM ${table} a WHERE a.id = $1 AND ${artifactReadSql('a', '$2', kind)}`,
    [id, email]
  )
  if (!r.rows.length) return { kind, id, reason: 'gone' }
  const x = r.rows[0]
  const title = typeof x.title === 'string' ? x.title.slice(0, 300) : undefined
  if (sessionId != null && String(x.session_id) !== String(sessionId)) return { kind, id, reason: 'other_chat', title }
  if (x.writable !== true) return { kind, id, reason: 'read_only', title }
  if (x.live === true) return { kind, id, reason: 'busy', phase: x.version_phase === 'reviewing' ? 'reviewing' : 'generating', retryAfterMs: Number(x.retry_ms), title }
  return { kind, id, reason: 'busy', title }
}

/**
 * Revises artifact `id` of `kind` in chat `sessionId` as `userEmail`. Returns the version it became, or `{ refused }` with the reason (the savepoint is rolled
 * back first: the row, its draft and its lease are exactly as they were). `final` (default true) clears the lease with the write: pass false for a revision
 * that another revision of the same artifact in the same answer follows.
 */
export async function reviseOwnedArtifact(
  c: DbClient,
  userEmail: string,
  sessionId: unknown,
  kind: VersionedKind,
  id: string,
  content: RevisedContent,
  lease: { claim: string; review?: 'passed' | 'fixed' | 'incomplete' } | null,
  { final = true }: { final?: boolean } = {}
): Promise<{ versionNo: number } | { refused: RefusedEdit }> {
  const table = TABLE[kind]
  const own = `id = $1 AND session_id = $2 AND ${artifactWriteSql(table, '$3', kind)}`
  const fence = lease ? ' AND tweak_claim = $4::uuid' : ''
  const fenceParams = lease ? [lease.claim] : []
  const refuse = async (): Promise<{ refused: RefusedEdit }> => {
    await c.query('ROLLBACK TO SAVEPOINT revise_artifact')
    return { refused: await classifyRefusal(c, userEmail, kind, id, sessionId) }
  }
  await c.query('SAVEPOINT revise_artifact')
  try {
    const head = await c.query(`SELECT head_dirty FROM ${table} WHERE ${own}${fence} FOR UPDATE`, [id, sessionId, userEmail, ...fenceParams])
    if (!head.rows.length) return await refuse()
    if (head.rows[0].head_dirty === true) {
      // seal what the user left unsaved as its own version, content untouched; the phase goes back to idle so the seal is a sealed row, not an open one
      await withLeaseWrite(c, lease, 'draft_seal')
      await c.query(`UPDATE ${table} SET version_no = version_no + 1, version_phase = 'idle' WHERE ${own}${fence}`, [id, sessionId, userEmail, ...fenceParams])
    }
    await withLeaseWrite(c, lease, 'chat_edit')
    const set = contentSet(kind, content, 4 + fenceParams.length)
    let r
    try {
      // the visual review's outcome, on the version this write makes (the trigger reads it from the transaction; only the answer's last write for the artifact carries it)
      if (final && lease?.review) await c.query(`SELECT set_config('app.version_review', $1, true)`, [lease.review])
      r = await c.query(
        `UPDATE ${table} SET ${set.sets}, revision = revision + 1, updated_at = NOW(), updated_by = $3, version_phase = 'idle',
                version_no = CASE WHEN version_no = 0 THEN 2 ELSE version_no + 1 END${final ? ', tweak_claim = NULL, tweak_claim_until = NULL' : ''}
          WHERE ${own}${fence} RETURNING version_no`,
        [id, sessionId, userEmail, ...fenceParams, ...set.params]
      )
    } finally {
      // the outcome is for this write only: reset it right after (another artifact's write in this transaction must not inherit it). Best effort: when the write
      // failed the transaction may be aborted, and the reset must never replace the real error (the lease-busy 55006 is handled by the caller); withLeaseWrite
      // clears it again at the start of the next write either way.
      await c.query(`SELECT set_config('app.version_review', '', true)`).catch(() => {})
    }
    if (!r.rows.length) return await refuse()
    await c.query('RELEASE SAVEPOINT revise_artifact')
    return { versionNo: Number(r.rows[0].version_no) }
  } catch (e) {
    // the head trigger's lock (55006): another edit holds the row and this turn does not hold the lease. Anything else is a real failure.
    if (!isLeaseBusy(e)) throw e
    return await refuse()
  }
}
