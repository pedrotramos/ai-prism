// Admin Costs page API: billed cost of this installation from the system
// tables (server/domains/costs/costs.ts), run with the admin's own OBO token.
//
//   GET /api/costs/meta                       breakdowns, tag keys, default period (no warehouse call)
//   GET /api/costs?by=resource|model|person|tag[&from=YYYY-MM-DD&to=YYYY-MM-DD][&tag=<key>]
//
// Errors answer {code}: 400 bad_breakdown | bad_period | bad_tag, 403 no_access
// (the admin lacks SELECT on the system tables or CAN USE on the warehouse),
// 503 no_warehouse, 504 timeout, 502 query_failed. Non-admins get 403 from
// requireAdmin before anything runs.
import { authed } from '../../../routes/authed.ts'
import type { Express, RequestHandler } from 'express'
import { auth as realAuth } from '../../../middleware/auth.ts'
import { requireAdmin as realRequireAdmin } from '../../../middleware/requireAdmin.ts'
import { withLakebaseProject } from '../../../lakebaseProject.ts'
import type { LakebaseIds } from '../../../lakebaseProject.ts'
import { BREAKDOWNS, MAX_PERIOD_DAYS, buildInfo, costScope, parsePeriod, queryCosts, classifyCostsError } from '../costs.ts'
import { execStatement } from '../../../warehouse.ts'
import { logger } from '../../../log.ts'

interface CostRouteDeps {
  auth?: RequestHandler
  requireAdmin?: RequestHandler
  exec?: typeof execStatement
  env?: Record<string, string | undefined>
  now?: () => Date
  resolveLakebase?: (env: Record<string, string | undefined>) => Promise<LakebaseIds>
}

// an upstream error may echo request details; the caller's token never reaches a log line
function scrub(text: unknown, token: string) {
  const s = String(text || '')
  return token && token.length >= 8 ? s.split(token).join('[redacted]') : s
}

export default function registerCostRoutes(app: Express, deps: CostRouteDeps = {}) {
  const auth = deps.auth || realAuth
  const requireAdmin = deps.requireAdmin || realRequireAdmin
  const exec = deps.exec || execStatement
  const env = deps.env || process.env
  const now = deps.now || (() => new Date())
  const resolveLakebase = deps.resolveLakebase

  app.get('/api/costs/meta', auth, requireAdmin, async function costsMetaHandler(req, res) {
    const scope = costScope(await withLakebaseProject(env, resolveLakebase))
    res.set('Cache-Control', 'no-store')
    res.json({
      breakdowns: BREAKDOWNS,
      tagKeys: scope.tagKeys,
      defaultPeriod: parsePeriod({}, now()),
      maxDays: MAX_PERIOD_DAYS,
      build: buildInfo(env),
      costTag: scope.appTag,
      // how Lakebase compute is identified: 'project' (Autoscaling UID), 'instance' (Provisioned id) or 'tag' (tagged rows only)
      lakebase: scope.lakebase,
      // false: no valid DATABRICKS_WORKSPACE_ID, so infrastructure is not read (fail closed)
      infraAvailable: scope.infraAvailable,
    })
  })

  app.get('/api/costs', auth, requireAdmin, async function costsHandler(req, res) {
    res.set('Cache-Control', 'no-store')
    try {
      const out = await queryCosts({ token: authed(req).token, by: req.query.by, query: req.query, env, exec, now: now(), resolveLakebase })
      res.json(out)
    } catch (e) {
      const { status, code } = classifyCostsError(e)
      if (status >= 500 || code === 'no_access') {
        logger.warn(`costs: ${code} (by=${String(req.query.by).slice(0, 20)}): ${scrub((e as Error | null)?.message, authed(req).token)}`)
      }
      res.status(status).json({ code })
    }
  })
}
