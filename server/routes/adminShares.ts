// The admin sharing list and revoke (ui-polish-r3 SH6, #10; the Observability Center, O2). Admin only; metadata only, never content.
//
//   GET    /api/admin/shares?status=&owner=&limit=&cursor=
//                                              200 { items: AdminShareRow[], nextCursor|null }   (shared/observability.ts)
//                                              status active (default) | expired | revoked | all; owner an exact e-mail; limit 1..100 (25).
//                                              No title, no token, no snapshot: the database function returns none of them (0047).
//                                              `recipientsCount` keeps the SH6 card working until O4 replaces it.
//                                              400 invalid_limit | invalid_cursor | invalid_status | invalid_owner
//   POST   /api/admin/shares/:id/revoke       body { reason } (1..500 characters after trimming)
//                                              204 revoked: the revoke, the owner's notification and the audit row share.revoke
//                                              { by: 'admin', reason } commit together (nothing, if any of them fails)
//                                              400 invalid_id | reason_required | reason_too_long; 404 share_not_found (unknown, expired or already revoked)
//   DELETE /api/admin/shares/:id              TRANSITIONAL (removed by O4 with the SH6 card): the same revoke with no reason
//
// Admin gate: requireAdmin (the app's admin check) hands the transaction the app.is_admin flag; the database functions read that flag.
import { authed } from './authed.ts'
import type { Express, RequestHandler } from 'express'
import { auth as realAuth } from '../middleware/auth.ts'
import { requireAdmin as realRequireAdmin } from '../middleware/requireAdmin.ts'
import { ensureReady as realEnsureReady } from '../middleware/ensureReady.ts'
import { decodeCursor } from '../audit.ts'
import * as adminShares from '../db/adminShares.ts'
import { parseUserFilter } from './adminObservability.ts'
import { cleanAdminReason } from '../../shared/observability.ts'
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
      res.setHeader('Cache-Control', 'private, no-store')
      res.json(await adminShares.listAdminShares(authed(req).email, authed(req).token, { limit, cursor, status, owner }))
    } catch (e) {
      logger.warn('admin shares: list failed', { err: e })
      res.status(500).json({ error: 'internal_error' })
    }
  })

  async function revoke(req: import('express').Request, res: import('express').Response, reason: string | null) {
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
  }

  app.post('/api/admin/shares/:id/revoke', auth, requireAdmin, async (req, res) => {
    if (!adminShares.isShareId(req.params.id)) return res.status(400).json({ error: 'invalid_id' })
    const reason = cleanAdminReason((req.body as { reason?: unknown } | undefined)?.reason)
    if (reason === 'too_long') return res.status(400).json({ error: 'reason_too_long' })
    if (reason === null) return res.status(400).json({ error: 'reason_required' })
    await revoke(req, res, reason)
  })

  app.delete('/api/admin/shares/:id', auth, requireAdmin, async (req, res) => {
    if (!adminShares.isShareId(req.params.id)) return res.status(400).json({ error: 'invalid_id' })
    await revoke(req, res, null)
  })
}
