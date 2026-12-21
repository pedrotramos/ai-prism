// The admin sharing list and revoke (ui-polish-r3 SH6, #10; the Observability Center, O2). Admin only; metadata only, never content.
//
//   GET    /api/admin/shares?status=&owner=&limit=&cursor=
//                                              200 { items: AdminShareRow[], nextCursor|null }   (shared/observability.ts)
//                                              status active (default) | expired | revoked | all; owner an exact e-mail; limit 1..100 (25).
//                                              No title, no token, no snapshot: the database function returns none of them (0047).
//                                              `recipientsCount` is kept for API compatibility; no client reads it since O4.
//                                              400 invalid_limit | invalid_cursor | invalid_status | invalid_owner
//   POST   /api/admin/shares/:id/revoke       body { reason } (1..500 characters after trimming)
//                                              204 revoked: the revoke, the owner's notification and the audit row share.revoke
//                                              { by: 'admin', reason } commit together (nothing, if any of them fails)
//                                              400 invalid_id | reason_required | reason_too_long; 404 share_not_found (unknown, expired or already revoked)
//   (The transitional DELETE /api/admin/shares/:id was removed by O4: it answers 404 route-not-found.)
//
// Admin gate: requireAdmin (the app's admin check) hands the transaction the app.is_admin flag; the database functions read that flag.
import { authed } from '../../../routes/authed.ts'
import type { Express, RequestHandler } from 'express'
import { auth as realAuth } from '../../../middleware/auth.ts'
import { requireAdmin as realRequireAdmin } from '../../../middleware/requireAdmin.ts'
import { ensureReady as realEnsureReady } from '../../../middleware/ensureReady.ts'
import { decodeCursor } from '../../../audit.ts'
import * as adminShares from '../../../db/adminShares.ts'
import { parseUserFilter } from '../../../routes/adminObservability.ts'
import { cleanAdminReason } from '../../../../shared/observability.ts'
import { logger } from '../../../log.ts'

interface AdminShareRouteDeps {
  auth?: RequestHandler
  requireAdmin?: RequestHandler
  ensureReady?: typeof realEnsureReady
}

export default function registerAdminShareRoutes(app: Express, deps: AdminShareRouteDeps = {}) {
  const auth = deps.auth ?? realAuth
  const requireAdmin = deps.requireAdmin ?? realRequireAdmin
  const ensureReady = deps.ensureReady ?? realEnsureReady
  // design §5.1: every answer of these admin routes, errors and refusals included, is `private, no-store` (set before auth so a 401/403 carries it too)
  const noStore: RequestHandler = (_req, res, next) => {
    res.setHeader('Cache-Control', 'private, no-store')
    next()
  }

  // Mounted before every route of the family (and so before auth and requireAdmin): an unknown path's 404 carries it too. The per-route
  // `noStore` below stays, so a route registered without this prefix still has it.
  app.use('/api/admin/shares', noStore)

  app.get('/api/admin/shares', noStore, auth, requireAdmin, async (req, res) => {
    try {
      const q = req.query
      let limit: number | undefined
      if (q.limit !== undefined) {
        limit = typeof q.limit === 'string' && /^[0-9]{1,4}$/.test(q.limit) ? Number(q.limit) : NaN
        if (!Number.isInteger(limit) || limit < 1 || limit > adminShares.ADMIN_LIST.max) return res.status(400).json({ error: 'invalid_limit' })
      }
      let cursor: { at: string; id: string } | null = null
      if (q.cursor !== undefined) {
        cursor = decodeCursor(q.cursor)
        if (!cursor) return res.status(400).json({ error: 'invalid_cursor' })
      }
      let status: string | undefined
      if (q.status !== undefined) {
        if (typeof q.status !== 'string' || !adminShares.ADMIN_SHARE_STATUSES.includes(q.status)) return res.status(400).json({ error: 'invalid_status' })
        status = q.status
      }
      let owner: string | null = null
      if (q.owner !== undefined) {
        owner = parseUserFilter(q.owner)
        if (!owner) return res.status(400).json({ error: 'invalid_owner' })
      }
      await ensureReady(authed(req))
      res.json(await adminShares.listAdminShares(authed(req).email, authed(req).token, { limit, cursor, status, owner }))
    } catch (e) {
      logger.warn('admin shares: list failed', { err: e })
      res.status(500).json({ error: 'internal_error' })
    }
  })

  app.post('/api/admin/shares/:id/revoke', noStore, auth, requireAdmin, async (req, res) => {
    if (!adminShares.isShareId(req.params.id)) return res.status(400).json({ error: 'invalid_id' })
    const reason = cleanAdminReason((req.body as { reason?: unknown } | undefined)?.reason)
    if (reason === 'too_long') return res.status(400).json({ error: 'reason_too_long' })
    if (reason === null) return res.status(400).json({ error: 'reason_required' })
    const id = req.params.id as string
    try {
      await ensureReady(authed(req))
      const revoked = await adminShares.revokeShareAsAdmin(authed(req).email, authed(req).token, id, reason)
      logger.info('admin shares: revoke', { ok: revoked, notified: revoked })
      if (!revoked) return res.status(404).json({ error: 'share_not_found' })
      res.status(204).end()
    } catch (e) {
      logger.warn('admin shares: revoke failed', { err: e })
      res.status(500).json({ error: 'internal_error' })
    }
  })
}
