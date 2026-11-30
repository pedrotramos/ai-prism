// Sharing (ui-polish-r3). P1 introduces ONE route, for the project hardening (D84) only; the share routes of the next PRs
// (create, read, list, revoke, recipients, fork) live in this file too.
//
//   GET /api/shares/preview?sessionId=<id>   { dataSources, requiresAcknowledgment, sharedToolPayloads }
//
// preview: what data a chat of the caller's holds (kinds, labels and counts of its sources: never rows, arguments or results), so a
// dialog can say what leaves with it before the chat is exposed (today: moved into a project). Only the chat's CREATOR gets an
// answer: another user's chat, a chat of a project he left, a missing chat and an admin who is not the creator are all the same
// 404 session_not_found (no implicit admin access, and a chat's existence never leaks). A malformed or missing id is 400.
import { authed } from './authed.ts'
import type { Express } from 'express'
import { auth } from '../middleware/auth.ts'
import { ensureReady } from '../middleware/ensureReady.ts'
import { previewSession } from '../db/sharePreview.ts'
import { logger } from '../log.ts'

const ID_RE = /^[0-9]{1,18}$/

export default function registerShareRoutes(app: Express) {
  app.get('/api/shares/preview', auth, async (req, res) => {
    try {
      const sid = typeof req.query.sessionId === 'string' ? req.query.sessionId : ''
      if (!ID_RE.test(sid)) return res.status(400).json({ error: 'invalid_session_id' })
      await ensureReady(authed(req))
      const preview = await previewSession(authed(req).email, authed(req).token, sid)
      if (!preview) return res.status(404).json({ error: 'session_not_found' })
      res.json(preview)
    } catch (e) {
      logger.warn('shares: preview failed', { err: e })
      res.status(500).json({ error: 'internal_error' })
    }
  })
}
