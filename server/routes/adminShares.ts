// The admin sharing card (ui-polish-r3 SH6, arch review of SH5 #10). Admin only; metadata only, never content.
//
//   GET    /api/admin/shares?limit=&cursor=   200 { items: { id, mode, kind, artifactKind|null, createdBy, createdAt, expiresAt, recipients }[],
//                                                   nextCursor|null }   the ACTIVE shares (not revoked, not expired), newest first.
//                                              No title, no token, no snapshot: the database function returns none of them (0029).
//                                              400 invalid_limit | invalid_cursor
//   DELETE /api/admin/shares/:id              204 revoked (audited as share.revoke { by: 'admin' } in the same transaction)
//                                              400 invalid_id; 404 share_not_found (unknown or already revoked: one answer)
//
// Admin gate: requireAdmin (the app's admin check) hands the transaction the app.is_admin flag; the two database functions read that
// flag. It is the one admin flag the database has (0007); see the PR for the follow-up on that GUC.
import { authed } from './authed.ts'
import type { Express, RequestHandler } from 'express'
import { auth as realAuth } from '../middleware/auth.ts'
import { requireAdmin as realRequireAdmin } from '../middleware/requireAdmin.ts'
import { ensureReady as realEnsureReady } from '../middleware/ensureReady.ts'
import { decodeCursor } from '../audit.ts'
import * as adminShares from '../db/adminShares.ts'
import { logger } from '../log.ts'

interface AdminShareRouteDeps {
  auth?: RequestHandler
  requireAdmin?: RequestHandler
  ensureReady?: typeof realEnsureReady
}

export default function registerAdminShareRoutes(app: Express, deps: AdminShareRouteDeps = {}) {
  const auth = deps.auth ?? realAuth
  const requireAdmin = deps.requireAdmin ?? realRequireAdmin
  const ensureReady = deps.ensureReady ?? realEnsureReady

  app.get('/api/admin/shares', auth, requireAdmin, async (req, res) => {
    try {
      const q = req.query
      let limit: number | undefined
      if (q.limit !== undefined) {
        limit = typeof q.limit === 'string' && /^[0-9]{1,4}$/.test(q.limit) ? Number(q.limit) : NaN
        if (!Number.isInteger(limit) || limit < 1) return res.status(400).json({ error: 'invalid_limit' })
      }
      let cursor: { at: string; id: string } | null = null
      if (q.cursor !== undefined) {
        cursor = decodeCursor(q.cursor)
        if (!cursor) return res.status(400).json({ error: 'invalid_cursor' })
      }
      await ensureReady(authed(req))
      res.setHeader('Cache-Control', 'private, no-store')
      res.json(await adminShares.listAdminShares(authed(req).email, authed(req).token, { limit, cursor }))
    } catch (e) {
      logger.warn('admin shares: list failed', { err: e })
      res.status(500).json({ error: 'internal_error' })
    }
  })

  app.delete('/api/admin/shares/:id', auth, requireAdmin, async (req, res) => {
    const id = req.params.id as string
    if (!adminShares.isShareId(id)) return res.status(400).json({ error: 'invalid_id' })
    try {
      await ensureReady(authed(req))
      const revoked = await adminShares.revokeShareAsAdmin(authed(req).email, authed(req).token, id)
      if (!revoked) return res.status(404).json({ error: 'share_not_found' })
      res.status(204).end()
    } catch (e) {
      logger.warn('admin shares: revoke failed', { err: e })
      res.status(500).json({ error: 'internal_error' })
    }
  })
}
