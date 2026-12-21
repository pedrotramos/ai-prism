// The user's side of released UC skills (SK2): the default mode of one skill. The list rides on GET /api/skills (uc[]), the chat's
// override on PATCH /api/sessions/:id { skillModes }. A write only ever touches the caller's own row (user_skill_prefs is owner-only
// under row-level security, and the SQL names the caller too).
import type { Express, RequestHandler } from 'express'
import { authed } from '../../../routes/authed.ts'
import { auth as defaultAuth } from '../../../middleware/auth.ts'
import { loadUcSkillContext, setUserSkillMode } from '../../../db/ucSkills.ts'
import { isSkillMode } from '../ucSkills/modes.ts'
import { logger } from '../../../log.ts'
import type { AccessChecker } from '../ucSkills/access.ts'

export interface UcSkillsUserDeps {
  auth?: RequestHandler
  /** accepted for symmetry with the tests; the mode route needs no access check */
  checker?: AccessChecker
}

export default function registerUcSkillsUserRoutes(app: Express, deps: UcSkillsUserDeps = {}) {
  const auth = deps.auth || defaultAuth
  app.put('/api/skills/uc/:id/mode', auth, async (req, res) => {
    try {
      const { email, token } = authed(req)
      const id = Number(req.params.id)
      const mode = req.body?.mode
      if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: 'invalid_id', code: 'invalid_id' })
      if (!isSkillMode(mode)) return res.status(400).json({ error: 'invalid_mode', code: 'invalid_mode' })
      if (mode === 'auto') {
        const rel = (await loadUcSkillContext(email, token, null)).find((r) => r.id === id)
        if (rel?.disableModelInvocation) return res.status(400).json({ error: 'mode_capped', code: 'mode_capped' })
      }
      if (!(await setUserSkillMode(email, token, id, mode))) return res.status(404).json({ error: 'not_found', code: 'not_found' })
      res.json({ ok: true, id, mode })
    } catch (e) {
      logger.warn('uc-skills mode failed', { err: e })
      res.status(500).json({ error: 'internal_error', code: 'internal_error' })
    }
  })
}
