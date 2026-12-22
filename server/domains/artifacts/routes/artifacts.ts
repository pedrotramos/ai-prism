// The Artifacts tab (ui-polish-r3 SH3, design P3).
//
//   GET    /api/artifacts?kind=&scope=mine|projects&projectId=&q=&cursor=&limit≤50
//            200 { items: { kind, id, title, updatedAt, updatedBy, sessionId|null, projectId|null, share: null, readOnly, owner }[],
//                  nextCursor|null }
//            400 invalid_kind | invalid_scope | invalid_limit | invalid_query | invalid_cursor | invalid_project_id
//          `mine` = what the caller created in his personal chats; `projects` = every artifact of the project chats he is a member of
//          (another member's is readOnly). `projectId` (F6, scope=projects only; 400 invalid_project_id elsewhere) narrows that to ONE project: it is ANDed onto the membership scope, never
//          a replacement, so a project the caller is not in (or left, or that does not exist) is the same empty page, never an error. `shared_with_me` / `shared_by_me` (SH6) = the artifact SHARES she received / made: `share` is
//          { token, mode, myRole } (myRole 'owner' for shared_by_me); a received item has no chat (sessionId null), "open" is its share.
//          `all` (V6, "Todos os acessíveis"): ONE item per artifact the caller reaches by any of those routes, the highest access winning; superseded copies the caller can
//          replace by their head, and temporary chats, are left out. Its items also carry { access, versionNo, versionCount, phase, sharedVersionNos? } (design-versioning.md
//          §4.6). A `versions` recipient sees the numbers she was given, never the head. The keyset applies AFTER the one-row-per-artifact step. The query default stays `mine`.
//   GET    /api/artifacts/:kind/:id/chat-snapshots   200 { count }: the live chat snapshots that still contain the artifact (the owner's
//          delete confirmation); 404 artifact_not_found for anyone but the chat's creator; 400 invalid_kind | invalid_id.
//   DELETE /api/artifacts/:kind/:id
//            204 the OWNER: the creator of the artifact's source chat (D83), whoever authored the artifact. The audit row is written by a
//            database trigger (migration 0026), in the same transaction, only for a delete that happened. Writes the `artifact.delete` audit row in the same transaction; an
//            image's Volume file is removed after the commit (best effort: a failure is logged and never fails the request).
//            400 invalid_kind | invalid_id; 404 artifact_not_found (missing, another user's, or a project he left: one answer);
//            403 not_owner (he can read it but did not create its chat). `owner` and `readOnly` in the list follow the same rule.
//          The database enforces it too: aips_session_owner_delete (0026) lets the chat creator delete, and no one else but the author.
import { authed } from '../../../routes/authed.ts'
import type { Express, RequestHandler } from 'express'
import { auth as realAuth } from '../../../middleware/auth.ts'
import { ensureReady as realEnsureReady } from '../../../middleware/ensureReady.ts'
import * as artifacts from '../../../db/artifacts.ts'
import { deleteImageFiles as realDeleteImageFiles } from '../../../imageStore.ts'
import { ARTIFACT_KINDS, parseArtifactsQuery } from '../artifactsList.ts'
import type { ArtifactKind } from '../artifactsList.ts'
import { logger } from '../../../log.ts'
import { getSelectedDeckTemplate as realGetTemplate } from '../../../db/deckTemplates.ts'
import { deckTemplateKey } from '../../../../shared/deckTokenStyle.ts'

const ID_RE = /^[0-9]{1,18}$/

interface ArtifactRouteDeps {
  auth?: RequestHandler
  ensureReady?: typeof realEnsureReady
  listArtifacts?: typeof artifacts.listArtifacts
  deleteArtifact?: typeof artifacts.deleteArtifact
  countChatSnapshots?: typeof artifacts.countChatSnapshots
  deleteImageFiles?: typeof realDeleteImageFiles
  getTemplate?: (email: string, token: string) => Promise<Parameters<typeof deckTemplateKey>[0]>
}

// `deps` overrides the collaborators in tests; production passes nothing.
export default function registerArtifactRoutes(app: Express, deps: ArtifactRouteDeps = {}) {
  const { auth = realAuth, ensureReady = realEnsureReady, listArtifacts = artifacts.listArtifacts, deleteArtifact = artifacts.deleteArtifact, countChatSnapshots = artifacts.countChatSnapshots, deleteImageFiles = realDeleteImageFiles, getTemplate = realGetTemplate } = deps

  app.get('/api/artifacts', auth, async (req, res) => {
    const query = parseArtifactsQuery(req.query as Record<string, unknown>)
    if (!query.ok) return res.status(query.status).json({ error: query.error })
    try {
      await ensureReady(authed(req))
      // the design-system key of the caller goes into every thumbnail URL (a DS edit changes them); a template that cannot be read draws with the defaults
      const templateKey = deckTemplateKey(await getTemplate(authed(req).email, authed(req).token).catch(() => null))
      res.json(await listArtifacts(authed(req).email, authed(req).token, query, { templateKey }))
    } catch (e) {
      logger.warn('artifacts: list failed', { err: e })
      res.status(500).json({ error: 'internal_error' })
    }
  })

  app.get('/api/artifacts/:kind/:id/chat-snapshots', auth, async (req, res) => {
    const kind = req.params.kind as string
    const id = req.params.id as string
    if (!(ARTIFACT_KINDS as readonly string[]).includes(kind)) return res.status(400).json({ error: 'invalid_kind' })
    if (!ID_RE.test(id)) return res.status(400).json({ error: 'invalid_id' })
    try {
      await ensureReady(authed(req))
      const count = await countChatSnapshots(authed(req).email, authed(req).token, kind as ArtifactKind, id)
      if (count === null) return res.status(404).json({ error: 'artifact_not_found' })
      res.setHeader('Cache-Control', 'private, no-store')
      res.json({ count })
    } catch (e) {
      logger.warn('artifacts: chat-snapshot count failed', { err: e })
      res.status(500).json({ error: 'internal_error' })
    }
  })

  app.delete('/api/artifacts/:kind/:id', auth, async (req, res) => {
    const kind = req.params.kind as string
    const id = req.params.id as string
    if (!(ARTIFACT_KINDS as readonly string[]).includes(kind)) return res.status(400).json({ error: 'invalid_kind' })
    if (!ID_RE.test(id)) return res.status(400).json({ error: 'invalid_id' })
    try {
      await ensureReady(authed(req))
      const result = await deleteArtifact(authed(req).email, authed(req).token, kind as ArtifactKind, id)
      if (result.status === 'not_found') return res.status(404).json({ error: 'artifact_not_found' })
      if (result.status === 'not_owner') return res.status(403).json({ error: 'not_owner' })
      // the row is gone (committed): now the Volume file of an image, best effort
      if (result.imagePath) {
        const { failed } = await deleteImageFiles(authed(req).token, [result.imagePath]).catch(() => ({ failed: 1 }))
        if (failed) logger.warn('artifacts: the image file was not removed from the Volume', { kind })
      }
      res.status(204).end()
    } catch (e) {
      logger.warn('artifacts: delete failed', { err: e })
      res.status(500).json({ error: 'internal_error' })
    }
  })
}
