// Org settings (retention, org instructions) and the admin audit trail (W2-5).
//
//   GET  /api/admin/settings          { retentionDays, orgInstructions, retentionLastSweepAt, sharing, limits }
//   PUT  /api/admin/settings          { retentionDays?, orgInstructions?, sharing? } → the saved settings
//                                     sharing: a PARTIAL policy (server/domains/artifacts/sharingPolicy.ts): { projects: 'on'|'off', sharedToolPayloads:
//                                     'author_only'|'all', ... }, merged over the stored one and audited ('settings.update')
//   GET  /api/admin/audit?cursor&limit&action&actor newest first: { items, nextCursor }; `action` is a literal prefix ('share.'),
//                                     `actor` an exact actor hash; `actorLabel` (the e-mail) is set only for a current admin
//
// Admin only (requireAdmin sets authed(req).isAdmin, the server-side proof handed to
// the db layer as the admin flag). A settings save writes its admin_audit row
// in the same transaction (server/db/admin.js). Registering these routes also
// installs the org-instructions context provider for the turn routes.
import { authed } from './authed.ts'
import type { Express, Response } from 'express'
import { auth } from '../middleware/auth.ts'
import { requireAdmin } from '../middleware/requireAdmin.ts'
import {
  ORG_INSTRUCTIONS_MAX_CHARS,
  RETENTION_DAYS_MAX,
  getAppSettings,
  listAdminAudit,
  updateAppSettings,
  validateSettingsPatch,
} from '../db/admin.ts'
import { installOrgInstructions, invalidateOrgInstructions } from '../domains/chat/orgInstructions.ts'
import { logger } from '../log.ts'
import { actorHash } from '../audit.ts'
import { listAppAdmins } from '../db/admins.ts'
import { ownerEmail } from '../authz.ts'

const ACTION_PREFIX_RE = /^[a-z_.]{1,48}$/
const ACTOR_RE = /^[A-Za-z0-9:_.-]{1,64}$/

const LIMITS = Object.freeze({ retentionDaysMax: RETENTION_DAYS_MAX, orgInstructionsMaxChars: ORG_INSTRUCTIONS_MAX_CHARS })

function fail(res: Response, e: unknown, what: string) {
  logger.warn(`${what} failed`, { err: e })
  res.status(500).json({ error: 'internal_error' })
}

export default function registerAdminSettingsRoutes(app: Express) {
  installOrgInstructions()

  app.get('/api/admin/settings', auth, requireAdmin, async (req, res) => {
    try {
      res.json({ ...(await getAppSettings(authed(req).email, authed(req).token)), limits: LIMITS })
    } catch (e) {
      fail(res, e, 'admin settings read')
    }
  })

  app.put('/api/admin/settings', auth, requireAdmin, async (req, res) => {
    const { patch, error } = validateSettingsPatch(req.body)
    if (error) return res.status(400).json({ error })
    try {
      const saved = await updateAppSettings(authed(req).email, authed(req).token, patch!, { admin: authed(req).isAdmin === true })
      invalidateOrgInstructions()
      res.json({ ...saved, limits: LIMITS })
    } catch (e) {
      fail(res, e, 'admin settings save')
    }
  })

  app.get('/api/admin/audit', auth, requireAdmin, async (req, res) => {
    const cursor = typeof req.query.cursor === 'string' && req.query.cursor ? req.query.cursor : null
    // listAdminAudit clamps the page size (1..AUDIT_PAGE_MAX, default AUDIT_PAGE_DEFAULT)
    const limit = typeof req.query.limit === 'string' ? req.query.limit : undefined
    const action = typeof req.query.action === 'string' && req.query.action ? req.query.action : null
    const actor = typeof req.query.actor === 'string' && req.query.actor ? req.query.actor : null
    if (action && !ACTION_PREFIX_RE.test(action)) return res.status(400).json({ error: 'invalid action' })
    if (actor && !ACTOR_RE.test(actor)) return res.status(400).json({ error: 'invalid actor' })
    try {
      const { email, token } = authed(req)
      const page = await listAdminAudit(email, token, { cursor, limit, action, actor } as never, { admin: authed(req).isAdmin === true })
      // admins see who acted: the label (an e-mail) exists only for a CURRENT admin; every other hash stays a hash
      const labels = new Map<string, string>()
      if (page.items.length) {
        for (const a of await listAppAdmins(email, token)) if (a.kind === 'user') labels.set(actorHash(a.principal), a.principal)
        const owner = ownerEmail()
        if (owner) labels.set(actorHash(owner), owner)
      }
      res.json({ ...page, items: page.items.map((x) => (labels.has(x.actorHash) ? { ...x, actorLabel: labels.get(x.actorHash) } : x)) })
    } catch (e) {
      if ((e as { code?: string } | null)?.code === 'BAD_CURSOR') return res.status(400).json({ error: 'invalid cursor' })
      fail(res, e, 'admin audit read')
    }
  })
}
