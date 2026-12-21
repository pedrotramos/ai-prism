import { insertOwnedSpreadsheet } from '../ownerScopedWrites.ts'
import { artifactReadSql } from '../domains/artifacts/artifactAccess.ts'
import { withTx } from './pool.ts'
import type { DbClient, Ident } from './pool.ts'
import { readOnlyOf, liveSharedOf, editArtifact, claimArtifactTweak, releaseArtifactTweak } from './_internal.ts'
import type { Id, StudioWriteOpts } from './_internal.ts'

// ---- spreadsheets (see sanitizeSpreadsheet in blocks.js) — mirrors the deck
// helpers above: the model draws a `spreadsheet` prism-block, persisted here so
// it can be reloaded/exported (server/xlsx-export.js) independent of the message.
export async function createSpreadsheet(userEmail: Ident, userToken: Ident, sessionId: Id, title: unknown, spec?: unknown) {
  return withTx(userEmail, userToken, (c: DbClient) => insertOwnedSpreadsheet(c, userEmail, sessionId, title, spec))
}

export async function getSpreadsheet(userEmail: Ident, userToken: Ident, sheetId: Id) {
  return withTx(userEmail, userToken, async (c: DbClient) => {
    const r = await c.query(`SELECT d.id, d.session_id, d.title, d.spec, d.revision, d.updated_by, ${readOnlyOf('d', 'spreadsheet')} AS read_only, ${liveSharedOf('d', 'spreadsheet')} AS live_shared,
           EXISTS (SELECT 1 FROM chat_sessions vs WHERE vs.id = d.session_id) AS chat_visible
         FROM chat_spreadsheets d WHERE d.id = $1 AND ${artifactReadSql('d', '$2', 'spreadsheet')}`, [
      sheetId,
      userEmail,
    ])
    if (!r.rows.length) return null
    const x = r.rows[0]
    // sessionId (the chat of the artifact) only when the caller can read that chat, as for decks: the update_* tools refuse an artifact of another chat
    return { id: String(x.id), sessionId: x.session_id != null && x.chat_visible === true ? String(x.session_id) : null, title: x.title, ...(x.spec || {}), revision: Number(x.revision), updated_by: x.updated_by ?? null, read_only: x.read_only === true, live_shared: x.live_shared === true }
  })
}

/** How long an AI edit may hold a spreadsheet or a document before the lease lapses on its own (same as decks, 0014). */
export const SPREADSHEET_TWEAK_LEASE_SECONDS = 120
/**
 * Saves a spreadsheet. Returns { revision } (the new one) on success, or null when no row matched: the row
 * is gone / not the caller's, or (with `baseRevision`) it moved on since the caller read it, or (with
 * `claim`) the AI-edit lease was no longer the caller's. The route tells them apart by reading it again.
 */
export async function updateSpreadsheet(userEmail: Ident, userToken: Ident, sheetId: Id, title: unknown, spec?: unknown, baseRevision: number | null = null, claim: string | null = null, opts: StudioWriteOpts = {}) {
  return editArtifact(userEmail, userToken, 'chat_spreadsheets', 'title = $1, spec = $2', [title, JSON.stringify(spec || {})], sheetId, baseRevision, claim, opts)
}
/** Takes the AI-edit lease (see claimDeckTweak): one conditional UPDATE before the model call. */
export const claimSpreadsheetTweak = (userEmail: Ident, userToken: Ident, id: Id, baseRevision: number | null = null) =>
  claimArtifactTweak(userEmail, userToken, 'chat_spreadsheets', id, baseRevision, SPREADSHEET_TWEAK_LEASE_SECONDS)
export const releaseSpreadsheetTweak = (userEmail: Ident, userToken: Ident, id: Id, claim: unknown) => releaseArtifactTweak(userEmail, userToken, 'chat_spreadsheets', id, claim)
