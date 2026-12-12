import type { Request, Response, NextFunction } from 'express'
import { openUsageScope } from '../usage.ts'
import { requestIdentity } from '../requestIdentity.ts'
import { bindIdentity } from '../identityBinding.ts'
import { touchMaintenance } from '../maintenance.ts'

// ---- auth (on-behalf-of the signed-in Databricks user) ----
// identity rules (Apps runtime vs local dev) live in requestIdentity.js
/** The client's keep-alive ping (client/src/lib/keepAlive.ts): it keeps the database awake for someone who is there, so it never starts maintenance (D52). */
export function isKeepaliveRequest(req: { method?: string; path?: string }): boolean {
  return req.method === 'GET' && (req.path === '/api/keepalive' || req.path === '/api/keepalive/')
}

export function auth(req: Request, res: Response, next: NextFunction): unknown {
  const { email, token } = requestIdentity(req)
  if (!token) {
    return res.status(401).json({ error: 'Token de usuário não encontrado (OAuth do app).' })
  }
  if (!email) {
    return res.status(401).json({ error: 'Identidade do usuário não encontrada (x-forwarded-email).' })
  }
  // D52: the first authenticated request after an hour starts the maintenance round in the background (no timer ever wakes the database)
  if (!isKeepaliveRequest(req)) touchMaintenance() // the keep-alive ping must never be what wakes the database for cleanup
  // the identity is carried on the request object (no global Express augmentation)
  const authed = req as Request & { email?: string; token?: string }
  authed.email = email
  authed.token = token
  // the e-mail header must belong to the forwarded token (identityBinding.js);
  // then every gateway call made while serving this request is attributed to
  // this user in the cost ledger (taxímetro) — see server/usage.js
  bindIdentity(req, res, () => openUsageScope(authed as Parameters<typeof openUsageScope>[0], res, next))
}
