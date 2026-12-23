import type { Request, Response, NextFunction } from 'express'
import { isAdmin } from '../authz.ts'
import { ensureReady } from './ensureReady.ts'
import { logger } from '../log.ts'
import { sendIdentityUnverified } from '../identityBinding.ts'

// admin gate for management routes: 403 admin_required for signed-in non-admins; 500 internal_error when the check itself fails.
// Both answer {error, code} with the same stable key and never a message text.
// req.isAdmin = true is the server-side proof the routes behind this gate hand
// to db.js as { admin: true } (app.is_admin = 'on' for row-level security). It
// is set here, after authz.isAdmin, and never read from the request.
export async function requireAdmin(req: Request, res: Response, next: NextFunction): Promise<unknown> {
  // email/token were set by auth() (carried on the request object)
  const r = req as Request & { email: string; token: string; isAdmin?: boolean; identityUnverified?: boolean }
  r.isAdmin = false
  // S-01 (D19 = B): this is the one definition of "admin route". While the identity binding could not verify the token
  // (SCIM down), no admin route runs, whatever its method; checked before any lookup, so it holds even if the database is down too
  if (r.identityUnverified) return sendIdentityUnverified(res)
  try {
    await ensureReady(r)
    // C-10: a mutation (anything but GET/HEAD/OPTIONS) revalidates the admin list and SCIM groups; reads may use the 60 s cache
    const fresh = !['GET', 'HEAD', 'OPTIONS'].includes(String(req.method || 'GET').toUpperCase())
    if (await isAdmin(r.email, r.token, { fresh })) {
      r.isAdmin = true
      return next()
    }
    res.status(403).json({ error: 'admin_required', code: 'admin_required' })
  } catch (e) {
    // the cause (a connection error can carry host and port) goes to the log, never to the caller
    logger.warn('requireAdmin failed', { err: e })
    res.status(500).json({ error: 'internal_error', code: 'internal_error' })
  }
}
