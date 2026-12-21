import { insertOwnedDocument } from '../ownerScopedWrites.ts'
import { artifactReadSql } from '../domains/artifacts/artifactAccess.ts'
import { withTx } from './pool.ts'
import type { DbClient, Ident } from './pool.ts'
import { readOnlyOf, liveSharedOf, editArtifact, claimArtifactTweak, releaseArtifactTweak } from './_internal.ts'
import type { Id, StudioWriteOpts } from './_internal.ts'

// ---- documents (the model writes a `document` prism-block as markdown) —
// mirrors the deck/spreadsheet helpers: persisted so the Document Studio can
// reload/edit/export (DOCX/Markdown/PDF) independent of the chat message.
export async function createDocument(userEmail: Ident, userToken: Ident, sessionId: Id, title: unknown, markdown?: unknown) {
  return withTx(userEmail, userToken, (c: DbClient) => insertOwnedDocument(c, userEmail, sessionId, title, markdown))
}

export async function getDocument(userEmail: Ident, userToken: Ident, docId: Id) {
  return withTx(userEmail, userToken, async (c: DbClient) => {
    const r = await c.query(`SELECT d.id, d.session_id, d.title, d.markdown, d.revision, d.updated_by, ${readOnlyOf('d', 'document')} AS read_only, ${liveSharedOf('d', 'document')} AS live_shared,
           EXISTS (SELECT 1 FROM chat_sessions vs WHERE vs.id = d.session_id) AS chat_visible
         FROM chat_documents d WHERE d.id = $1 AND ${artifactReadSql('d', '$2', 'document')}`, [
      docId,
      userEmail,
    ])
    if (!r.rows.length) return null
    const x = r.rows[0]
    return { id: String(x.id), sessionId: x.session_id != null && x.chat_visible === true ? String(x.session_id) : null, title: x.title, markdown: x.markdown || '', revision: Number(x.revision), updated_by: x.updated_by ?? null, read_only: x.read_only === true, live_shared: x.live_shared === true }
  })
}

/** Saves a document; same contract as updateSpreadsheet. */
export async function updateDocument(userEmail: Ident, userToken: Ident, docId: Id, title: unknown, markdown?: string | null, baseRevision: number | null = null, claim: string | null = null, opts: StudioWriteOpts = {}) {
  return editArtifact(userEmail, userToken, 'chat_documents', 'title = $1, markdown = $2', [title, markdown || ''], docId, baseRevision, claim, opts)
}
export const claimDocumentTweak = (userEmail: Ident, userToken: Ident, id: Id, baseRevision: number | null = null) =>
  claimArtifactTweak(userEmail, userToken, 'chat_documents', id, baseRevision, DOCUMENT_TWEAK_LEASE_SECONDS)
export const releaseDocumentTweak = (userEmail: Ident, userToken: Ident, id: Id, claim: unknown) => releaseArtifactTweak(userEmail, userToken, 'chat_documents', id, claim)

export const DOCUMENT_TWEAK_LEASE_SECONDS = 120
