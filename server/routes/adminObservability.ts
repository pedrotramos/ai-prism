// The Observability Center's read routes (item 28, O2). Admin only; METADATA only (D6): counts, kinds, e-mails and dates, never a title or
// a message. Every answer is `Cache-Control: private, no-store` and every error is `{ error, code }` with the same stable key.
//
//   GET /api/admin/observability/meta       200 { tabs, maxPeriodDays, pendingAgentRequests }
//   GET /api/admin/observability/activity   ?from=&to= (ISO days, UTC, from <= to <= today, at most 90 days; none = the last 30 days)
//                                           &user=<an exact e-mail> (a drill-down: observability.user_view is audited BEFORE the read)
//                                           200 ActivityResponse (shared/observability.ts)
//                                           400 bad_period | invalid_user; 503 activity_timeout (the database's 10 s limit); 500 internal_error
import { authed } from './authed.ts'
import type { Express, RequestHandler } from 'express'
import { auth as realAuth } from '../middleware/auth.ts'
import { requireAdmin as realRequireAdmin } from '../middleware/requireAdmin.ts'
import { ensureReady as realEnsureReady } from '../middleware/ensureReady.ts'
import { parsePeriod, CostsError } from '../domains/costs/costs.ts'
import * as realObservability from '../db/observability.ts'
import { ACTIVITY_MAX_DAYS } from '../../shared/observability.ts'
import { logger } from '../log.ts'

interface ObservabilityRouteDeps {
  auth?: RequestHandler
  requireAdmin?: RequestHandler
  ensureReady?: typeof realEnsureReady
  /** the database layer (tests stub it) */
  observability?: Pick<typeof realObservability, 'meta' | 'activityReport' | 'recordUserView'>
}

const DAY_MS = 86_400_000
const USER_MAX = 256
const LOCAL_MAX = 64

/** An exact e-mail (lowercased), or null: one @, no whitespace, no wildcard in the domain, bounded. The database compares it with `=`. */
export function parseUserFilter(v: unknown): string | null {
  if (typeof v !== 'string') return null
  const s = v.trim().toLowerCase()
  const m = /^([^\s@]+)@([^\s@%*?]+\.[^\s@%*?]+)$/.exec(s)
  return m && s.length <= USER_MAX && (m[1] as string).length <= LOCAL_MAX ? s : null
}

// every error carries the same `private, no-store` as a success (a cached 503 or 400 must never be replayed)
const fail = (res: import('express').Response, status: number, code: string) => {
  res.setHeader('Cache-Control', 'private, no-store')
  return res.status(status).json({ error: code, code })
}

export default function registerAdminObservabilityRoutes(app: Express, deps: ObservabilityRouteDeps = {}) {
  const auth = deps.auth ?? realAuth
  const requireAdmin = deps.requireAdmin ?? realRequireAdmin
  const ensureReady = deps.ensureReady ?? realEnsureReady
  const db = deps.observability ?? realObservability

  // Mounted FIRST, before auth and requireAdmin: their 401/403 (and an unknown path's 404) are sent from inside the middleware chain, so a
  // header set only in the handlers or in fail() would miss them. Every response under this prefix is never cached.
  const noStore: RequestHandler = (_req, res, next) => {
    res.setHeader('Cache-Control', 'private, no-store')
    next()
  }
  app.use('/api/admin/observability', noStore)

  app.get('/api/admin/observability/meta', auth, requireAdmin, async (req, res) => {
    try {
      await ensureReady(authed(req))
      res.setHeader('Cache-Control', 'private, no-store')
      res.json(await db.meta(authed(req).email, authed(req).token))
    } catch (e) {
      logger.warn('observability: meta failed', { err: e })
      fail(res, 500, 'internal_error')
    }
  })

  app.get('/api/admin/observability/activity', auth, requireAdmin, async (req, res) => {
    let period: { from: string; to: string }
    try {
      period = parsePeriod(req.query as { from?: unknown; to?: unknown })
    } catch (e) {
      if (e instanceof CostsError) return fail(res, 400, 'bad_period')
      throw e
    }
    if ((Date.parse(`${period.to}T00:00:00Z`) - Date.parse(`${period.from}T00:00:00Z`)) / DAY_MS + 1 > ACTIVITY_MAX_DAYS) return fail(res, 400, 'bad_period')
    let user: string | null = null
    if (req.query.user !== undefined) {
      user = parseUserFilter(req.query.user)
      if (!user) return fail(res, 400, 'invalid_user')
    }
    try {
      await ensureReady(authed(req))
      const { email, token } = authed(req)
      // the audit row comes first: a drill-down whose audit write fails returns no data
      if (user) await db.recordUserView(email, token, user, period)
      const out = await db.activityReport(email, token, { ...period, user }, { log: (f) => logger.info('observability: activity', f) })
      res.setHeader('Cache-Control', 'private, no-store')
      res.json(out)
    } catch (e) {
      if ((e as { code?: string } | null)?.code === '57014') {
        logger.warn('observability: activity timed out', { err: e })
        return fail(res, 503, 'activity_timeout')
      }
      logger.warn('observability: activity failed', { err: e })
      fail(res, 500, 'internal_error')
    }
  })
}
