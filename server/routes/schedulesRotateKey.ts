// POST /api/admin/schedules/rotate-key: "Rotacionar chave agora" (design-schedules-jobs.md §15.19.5). Incidents only: it runs the key ring's normal rotation
// path once (server/scheduler/keyRotation.ts rotateNow, behind the advisory-lock leader), whatever the age of the newest key; the grants migrate to the new
// key on their next write.
//
// Admin only (requireAdmin), behind the CSRF guard of /api (server/middleware/index.ts), a small JSON class (JSON_ROUTE_LIMITS), audited as
// `schedules.rotate_key`. The answer is {primary, createdAt} and nothing else: never a key, a token or an upstream message. A failure answers a fixed
// code; the error text is neither returned nor logged. The audit row cannot share the rotation's transaction (the key lives in Unity Catalog), so if the
// row cannot be written the route answers 500 `audit_failed` with `rotated: true`: the key is rotated, no audit row exists, and nothing is retried.
import type { Express, RequestHandler } from 'express'
import { authed } from './authed.ts'
import { auth as realAuth } from '../middleware/auth.ts'
import { requireAdmin as realRequireAdmin } from '../middleware/requireAdmin.ts'
import { logger } from '../log.ts'

export interface RotateKeyResult {
  primary: string
  createdAt: number
}
type Who = { email: string; token: string | null }

export interface SchedulesRotateKeyDeps {
  auth?: RequestHandler
  requireAdmin?: RequestHandler
  /** runs the rotation; default: the production wiring (server/scheduler/rotateKeyAdmin.ts) */
  rotate?: (who: Who) => Promise<RotateKeyResult>
  /** writes the audit row after a rotation; default: admin_audit in its own transaction */
  audit?: (who: Who, details: Record<string, unknown>) => Promise<void>
}

const SAFE_CODE = /^[a-z][a-z0-9_]{1,40}$/

export default function registerSchedulesRotateKeyRoutes(app: Express, deps: SchedulesRotateKeyDeps = {}) {
  const auth = deps.auth || realAuth
  const requireAdmin = deps.requireAdmin || realRequireAdmin

  app.post('/api/admin/schedules/rotate-key', auth, requireAdmin, async (req, res) => {
    const who: Who = { email: authed(req).email, token: authed(req).token ?? null }
    let result: RotateKeyResult
    try {
      const rotate = deps.rotate ?? (await import('../scheduler/rotateKeyAdmin.ts')).realRotateKey
      result = await rotate(who)
    } catch (e) {
      const raw = (e as { code?: unknown } | null)?.code
      const code = typeof raw === 'string' && SAFE_CODE.test(raw) ? raw : 'rotation_failed'
      logger.warn(`schedules rotate-key failed code=${code}`)
      return res.status(code === 'rotation_busy' ? 409 : 503).json({ error: 'rotation_failed', code })
    }
    try {
      const audit = deps.audit ?? (await import('../scheduler/rotateKeyAdmin.ts')).realRotateKeyAudit
      await audit(who, { primary: result.primary })
    } catch {
      // The rotation and the audit row cannot share one transaction (the new key is created in Unity Catalog, outside the database), so the rotation is
      // ALREADY DONE here: the new key is primary and is never rolled back or repeated. Never answer 200 for an unaudited rotation: a fixed error that says
      // exactly that, so the admin records it by hand.
      logger.warn('schedules rotate-key audit failed code=audit_failed')
      return res.status(500).json({ error: 'audit_failed', code: 'audit_failed', rotated: true, primary: result.primary, createdAt: result.createdAt })
    }
    return res.json({ primary: result.primary, createdAt: result.createdAt })
  })
}
