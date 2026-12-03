// The caller's display preferences.
//
//   GET /api/preferences                       { showConfidence } (true when nothing was ever saved)
//   PUT /api/preferences { showConfidence }    { showConfidence } | 400 when it is not a boolean
//
// Own row only (user_preferences is owner-only under row-level security and the SQL names the caller).
import type { Express, RequestHandler } from 'express'
import { authed } from './authed.ts'
import { auth as defaultAuth } from '../middleware/auth.ts'
import { getUserPreferences, setShowConfidence } from '../db/preferences.ts'
import { logger } from '../log.ts'

export interface PreferencesDeps {
  auth?: RequestHandler
}

export default function registerPreferencesRoutes(app: Express, deps: PreferencesDeps = {}) {
  const auth = deps.auth || defaultAuth

  app.get('/api/preferences', auth, async (req, res) => {
    try {
      res.json(await getUserPreferences(authed(req).email, authed(req).token))
    } catch (e) {
      logger.warn('preferences read failed', { err: e })
      res.status(500).json({ error: 'internal_error' })
    }
  })

  app.put('/api/preferences', auth, async (req, res) => {
    const value = req.body?.showConfidence
    if (typeof value !== 'boolean') return res.status(400).json({ error: 'invalid_preferences' })
    try {
      res.json(await setShowConfidence(authed(req).email, authed(req).token, value))
    } catch (e) {
      logger.warn('preferences write failed', { err: e })
      res.status(500).json({ error: 'internal_error' })
    }
  })
}
