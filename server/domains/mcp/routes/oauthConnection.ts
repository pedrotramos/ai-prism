// The optional OAuth app connection: status for users, settings and Verify for admins (D60, runner-t7).
//
//   GET  /api/oauth-connection               the caller's CapabilityView (never called by /api/me: the client asks after the shell mounts)
//   GET  /api/admin/oauth-connection         admin: the view plus presence-only config, settings, build flags, redirect URL, requested
//                                            scopes, health and aggregate counts (never who: D48)
//   PUT  /api/admin/oauth-connection         admin, audited: { enabled, features: { offlineSchedules, budgetUsage } }; 409
//                                            feature_unsupported (with the names) while a feature's build flag is false
//   POST /api/admin/oauth-connection/verify  admin, 6/min: ONE token-endpoint call with the client credentials and an invalid code
//
// No response carries a secret, a key or a token value; the client id (not a secret: the integration is a public client) appears only inside `schedules`. T8 adds the consent routes (authorize, callback, revoke).
import type { Express, RequestHandler } from 'express'
import { authed } from '../../../routes/authed.ts'
import { auth as realAuth } from '../../../middleware/auth.ts'
import { requireAdmin as realRequireAdmin } from '../../../middleware/requireAdmin.ts'
import { configPresence, orgFromConfig, processOauthConnection } from '../oauthConnection.ts'
import type { createOauthConnection } from '../oauthConnection.ts'
import { readHealthAs, readSettingsAs, writeOauthSettings } from '../../../db/oauthConnection.ts'
import type { OauthHealth } from '../../../db/oauthConnection.ts'
import { OAUTH_CALLBACK_PATH, OAUTH_CONNECTION_SUPPORTED, requestedScopes } from '../../../../shared/oauthConnection.ts'
import type { FeatureFlags, OauthSettings } from '../../../../shared/oauthConnection.ts'
import { logger } from '../../../log.ts'

export interface OauthConnectionDb {
  readSettings(email: string, token: string | null): Promise<OauthSettings>
  readHealth(email: string, token: string | null): Promise<OauthHealth>
  /** Aggregates only. T8 fills them from the grant table; until then nobody has a grant. */
  counts(email: string, token: string | null): Promise<{ consented: number; refused: number }>
  writeSettings(email: string, token: string | null, settings: OauthSettings): Promise<void>
}

export interface OauthConnectionRouteDeps {
  auth?: RequestHandler
  requireAdmin?: RequestHandler
  env?: Record<string, string | undefined>
  oauth?: ReturnType<typeof createOauthConnection>
  supported?: FeatureFlags
  db?: OauthConnectionDb
  /** the zero-ops card's `schedules` block (server/domains/schedules/schedulesAdminView.ts); default: the production wiring */
  schedules?: (who: { email: string; token: string | null }) => Promise<unknown>
}

const realDb: OauthConnectionDb = {
  readSettings: readSettingsAs,
  readHealth: readHealthAs,
  counts: async () => ({ consented: 0, refused: 0 }),
  writeSettings: writeOauthSettings,
}

const isBool = (v: unknown): v is boolean => typeof v === 'boolean'
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** The body of the PUT, or null when it is not exactly { enabled, features: { offlineSchedules, budgetUsage } } of booleans. */
function parseSettings(body: unknown): OauthSettings | null {
  if (!isObj(body) || Object.keys(body).length !== 2 || !isBool(body.enabled) || !isObj(body.features)) return null
  const f = body.features
  if (Object.keys(f).length !== 2 || !isBool(f.offlineSchedules) || !isBool(f.budgetUsage)) return null
  return { enabled: body.enabled, features: { offlineSchedules: f.offlineSchedules, budgetUsage: f.budgetUsage } }
}

export default function registerOauthConnectionRoutes(app: Express, deps: OauthConnectionRouteDeps = {}) {
  const auth = deps.auth || realAuth
  const requireAdmin = deps.requireAdmin || realRequireAdmin
  const env = deps.env || process.env
  const supported = deps.supported || OAUTH_CONNECTION_SUPPORTED
  const db = deps.db || realDb
  const oauth = () => deps.oauth || processOauthConnection()
  const fail = (res: Parameters<RequestHandler>[1], what: string, e: unknown) => {
    const code = (e as { code?: unknown } | null)?.code
    logger.warn(`${what} failed code=${typeof code === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(code) ? code : 'unknown'}`)
    return res.status(500).json({ error: 'internal_error', code: 'internal_error' })
  }

  /** The optional `schedules` block: a failure costs the card this block, never the response (the code only is logged). */
  const schedulesBlock = async (who: { email: string; token: string | null }): Promise<unknown> => {
    try {
      // production passes no deps and gets the real wiring; a caller that injects its own database (the tests) gets a block only if it injects the source too
      const source = deps.schedules ?? (deps.db ? null : await (await import('../../schedules/schedulesAdminView.ts')).realSchedulesAdminView(() => ({ configured: orgFromConfig(env).state === 'ready', clientId: String(env.OAUTH_CONNECTION_CLIENT_ID ?? '').trim() })))
      return source ? await source(who) : undefined
    } catch (e) {
      const code = (e as { code?: unknown } | null)?.code
      logger.warn(`oauth connection schedules block failed code=${typeof code === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(code) ? code : 'unknown'}`)
      return undefined
    }
  }

  app.get('/api/oauth-connection', auth, async function oauthConnectionStatus(req, res) {
    // capability() never throws: a failure inside is the 'unreachable' / 'internal' view, still a 200
    res.json(await oauth().capability(authed(req).email))
  })

  app.get('/api/admin/oauth-connection', auth, requireAdmin, async function oauthConnectionAdminGet(req, res) {
    try {
      const { email, token } = authed(req)
      const [view, settings, health, counts] = await Promise.all([oauth().capability(email), db.readSettings(email, token), db.readHealth(email, token), db.counts(email, token)])
      const host = String(req.get('x-forwarded-host') || req.get('host') || '')
      const schedules = await schedulesBlock({ email, token })
      res.json({
        ...view,
        config: configPresence(env),
        settings,
        supported,
        redirectUrl: `https://${host}${OAUTH_CALLBACK_PATH}`,
        requestedScopes: requestedScopes(settings.features),
        health,
        counts,
        ...(schedules === undefined ? {} : { schedules }),
      })
    } catch (e) {
      fail(res, 'oauth connection admin read', e)
    }
  })

  app.put('/api/admin/oauth-connection', auth, requireAdmin, async function oauthConnectionAdminPut(req, res) {
    try {
      const settings = parseSettings(req.body)
      if (!settings) return res.status(400).json({ error: 'invalid_setting', code: 'invalid_setting' })
      const unsupported = (['offlineSchedules', 'budgetUsage'] as const).filter((k) => settings.features[k] && !supported[k])
      if (unsupported.length) return res.status(409).json({ error: 'feature_unsupported', code: 'feature_unsupported', features: unsupported })
      const { email, token } = authed(req)
      await db.writeSettings(email, token, settings)
      oauth().invalidate()
      res.json({ settings, view: await oauth().capability(email) })
    } catch (e) {
      fail(res, 'oauth connection admin write', e)
    }
  })

  app.post('/api/admin/oauth-connection/verify', auth, requireAdmin, async function oauthConnectionVerify(req, res) {
    try {
      const host = String(req.get('x-forwarded-host') || req.get('host') || '')
      res.json(await oauth().verify(`https://${host}${OAUTH_CALLBACK_PATH}`))
    } catch (e) {
      fail(res, 'oauth connection verify', e)
    }
  })
}
