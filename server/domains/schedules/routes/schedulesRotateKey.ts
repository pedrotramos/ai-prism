// POST /api/admin/schedules/rotate-key: "Rotacionar chave agora" (design-schedules-jobs.md §15.19.5). Incidents only: it runs the key ring's normal rotation
// path once (server/domains/schedules/keyRotation.ts rotateNow, behind the advisory-lock leader), whatever the age of the newest key; the grants migrate to the new
// key on their next write.
//
// Admin only (requireAdmin), behind the CSRF guard of /api (server/middleware/index.ts), a small JSON class (JSON_ROUTE_LIMITS), audited as
// `schedules.rotate_key`. The answer is {primary, createdAt} and nothing else: never a key, a token or an upstream message. A failure answers a fixed
// code; the error text is neither returned nor logged.
//
// AUDIT BEFORE ACTING (the key is created in Unity Catalog, so the row cannot share the rotation's transaction): a 'started' row is written first, and if that
// fails nothing is rotated and the answer is 503 `audit_failed`. After the rotation a SECOND row records the outcome ('completed' with the new primary, or
// 'failed' with a fixed code); if that write fails the 'started' row still proves the action, so the answer stays 200 with the result.
import type { Express, RequestHandler } from 'express'
import { authed } from '../../../routes/authed.ts'
import { auth as realAuth } from '../../../middleware/auth.ts'
import { requireAdmin as realRequireAdmin } from '../../../middleware/requireAdmin.ts'
import { logger } from '../../../log.ts'

export interface RotateKeyResult {
  primary: string
  createdAt: number
}
type Who = { email: string; token: string | null }

export interface SchedulesRotateKeyDeps {
  auth?: RequestHandler
  requireAdmin?: RequestHandler
  /** runs the rotation; default: the production wiring (server/domains/schedules/rotateKeyAdmin.ts) */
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
    const audit = deps.audit ?? (await import('../rotateKeyAdmin.ts')).realRotateKeyAudit
    // AUDIT BEFORE ACTING: the 'started' row proves the admin's action. If it cannot be written nothing is rotated, so an unaudited rotation cannot happen.
    try {
      await audit(who, { outcome: 'started' })
    } catch {
      logger.warn('schedules rotate-key audit failed code=audit_failed')
      return res.status(503).json({ error: 'audit_failed', code: 'audit_failed' })
    }
    let result: RotateKeyResult
    try {
      const rotate = deps.rotate ?? (await import('../rotateKeyAdmin.ts')).realRotateKey
      result = await rotate(who)
    } catch (e) {
      const raw = (e as { code?: unknown } | null)?.code
      const code = typeof raw === 'string' && SAFE_CODE.test(raw) ? raw : 'rotation_failed'
      logger.warn(`schedules rotate-key failed code=${code}`)
      await outcome(audit, who, { outcome: 'failed', code })
      return res.status(code === 'rotation_busy' ? 409 : 503).json({ error: 'rotation_failed', code })
    }
    await outcome(audit, who, { outcome: 'completed', primary: result.primary })
    return res.json({ primary: result.primary, createdAt: result.createdAt })
  })
}

/** The second row: how it ended. The 'started' row already proves the action, so a failure here is logged (a fixed code) and never changes the answer. */
async function outcome(audit: NonNullable<SchedulesRotateKeyDeps['audit']>, who: Who, details: Record<string, unknown>): Promise<void> {
  try {
    await audit(who, details)
  } catch {
    logger.warn('schedules rotate-key outcome audit failed code=audit_failed')
  }
}
