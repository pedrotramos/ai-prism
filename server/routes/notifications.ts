// The bell (D3: the creator is told when an admin approves, rejects or revokes a broad share).
//
//   GET  /api/notifications?unread=1       { notifications: [{ id, kind, payload, createdAt, readAt }] }  the caller's own, newest first
//   POST /api/notifications/:id/read       204 | 404 (someone else's and a missing id are the same answer)
//
// A notification carries ids and the admin's reason, never chat content. They are written only by the database function that decides the share.
import { authed } from './authed.ts'
import type { Express, RequestHandler } from 'express'
import { auth as realAuth } from '../middleware/auth.ts'
import { ensureReady as realEnsureReady } from '../middleware/ensureReady.ts'
import { createNotificationStore } from '../db/studioAgentsApi.ts'
import type { NotificationStore } from '../db/studioAgentsApi.ts'
import { logger } from '../log.ts'

export interface NotificationRouteDeps {
  auth?: RequestHandler
  ensureReady?: typeof realEnsureReady
  store?: NotificationStore
}

export default function registerNotificationRoutes(app: Express, deps: NotificationRouteDeps = {}) {
  const auth = deps.auth ?? realAuth
  const ensureReady = deps.ensureReady ?? realEnsureReady
  const store = deps.store ?? createNotificationStore()
  const who = (req: Parameters<RequestHandler>[0]) => ({ email: authed(req).email, token: authed(req).token })

  app.get('/api/notifications', auth, async (req, res) => {
    try {
      await ensureReady(authed(req))
      const unreadOnly = req.query.unread === '1' || req.query.unread === 'true'
      res.setHeader('Cache-Control', 'private, no-store')
      res.json({ notifications: await store.list(who(req), { unreadOnly }) })
    } catch (e) {
      logger.warn('notifications: list failed', { err: e })
      res.status(500).json({ error: 'internal_error', code: 'internal_error' })
    }
  })

  app.post('/api/notifications/:id/read', auth, async (req, res) => {
    if (!/^[0-9]{1,15}$/.test(String(req.params.id))) return res.status(400).json({ error: 'invalid_id', code: 'invalid_id' })
    try {
      await ensureReady(authed(req))
      if (!(await store.markRead(who(req), Number(req.params.id)))) return res.status(404).json({ error: 'not_found', code: 'not_found' })
      res.status(204).end()
    } catch (e) {
      logger.warn('notifications: mark read failed', { err: e })
      res.status(500).json({ error: 'internal_error', code: 'internal_error' })
    }
  })
}
