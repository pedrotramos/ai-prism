// The optional OAuth app connection: the single feature-detect (D60, runner-t7).
//
// capability(email) answers "is this connection usable for this user right now, per feature?". It is used by the schedules and the budget
// (T5/T9/B2) and by nothing that login or chat needs (a test pins that). It NEVER throws and NEVER calls the network: it reads the
// presence of the deploy config (process constants), the admin's setting and the health row (each cached 60 s, dropped on a PUT) and the
// caller's own grant (T8 supplies the reader; until then there is none). Any internal error yields org 'unreachable' / 'internal', so a
// caller takes its fallback and never sees an exception.
//
// The network is touched only by verify() (the admin's button, one token-endpoint call) and, later, by consent and refresh (T8/T9); all of
// them report the outcome through reportTokenEndpoint(), the only writer of health. There is no timer and no polling (D52).
import { requestedScopes, FEATURE_FLAG, HEALTH_ERROR_CODES, OAUTH_CONNECTION_SUPPORTED, DEFAULT_OAUTH_SETTINGS } from '../../../shared/oauthConnection.ts'
import type { CapabilityView, Feature, FeatureFlags, FeatureReason, OauthSettings, OrgState, UserState } from '../../../shared/oauthConnection.ts'
import { normalizeOauthSettings, readHealthAs, readSettingsAs, reportHealth } from '../../db/oauthConnection.ts'
import type { OauthHealth } from '../../db/oauthConnection.ts'
import { logger } from '../../log.ts'

type Env = Record<string, string | undefined>

/** An unreachable verdict is forgotten after this long with no new failure: the next real call decides again. */
export const HEALTH_WINDOW_MS = 15 * 60_000
export const CACHE_TTL_MS = 60_000
export const VERIFY_TIMEOUT_MS = 10_000
const FEATURES: Feature[] = ['offline_schedules', 'budget_usage']

/** What T8 gives the capability for the caller's own grant (the row under RLS). Until then no reader exists and nobody has a grant. */
export interface GrantView {
  state: 'consented' | 'refused'
  code?: string
  scopes: readonly string[]
  sessionExpiresAt?: string
}

export interface OauthConnectionDeps {
  env: Env
  supported: FeatureFlags
  readSettings: (email: string) => Promise<OauthSettings>
  readHealth: (email: string) => Promise<OauthHealth>
  readGrant: (email: string) => Promise<GrantView | null>
  report: (ok: boolean, code: string | null | undefined) => Promise<void>
  fetch: typeof fetch
  now: () => number
}

const present = (v: string | undefined): boolean => typeof v === 'string' && v.trim() !== ''

/** The app's own public origin: A2A_OAUTH_REDIRECT_BASE when the operator overrides it, else the platform's DATABRICKS_APP_URL. */
const hasOrigin = (env: Env): boolean => present(env.A2A_OAUTH_REDIRECT_BASE) || present(env.DATABRICKS_APP_URL)

/**
 * The deploy config alone (no setting, no health): not_configured with the first missing piece, else ready. The integration is a PUBLIC client (§15.15, D-5),
 * so there is no client secret and no key env var to require: the client id, the workspace host and the app's origin are the whole of it. (The token key ring
 * is read at runtime from Unity Catalog secrets; whether it is available is the `schedules` block of the admin view, not a deploy-config question.)
 */
export function orgFromConfig(env: Env): { state: 'not_configured' | 'ready'; code: string | undefined } {
  if (!present(env.OAUTH_CONNECTION_CLIENT_ID)) return { state: 'not_configured', code: 'missing_client_id' }
  if (!present(env.DATABRICKS_HOST)) return { state: 'not_configured', code: 'missing_host' }
  if (!hasOrigin(env)) return { state: 'not_configured', code: 'missing_origin' }
  return { state: 'ready', code: undefined }
}

/** Presence only, for the admin card: never the value. */
export function configPresence(env: Env): { clientId: boolean; host: boolean; origin: boolean } {
  return { clientId: present(env.OAUTH_CONNECTION_CLIENT_ID), host: present(env.DATABRICKS_HOST), origin: hasOrigin(env) }
}

const safeCode = (code: unknown): string => (typeof code === 'string' && /^[a-z_0-9]{1,48}$/.test(code) && HEALTH_ERROR_CODES.includes(code) ? code : 'internal')

function offViews(over: Partial<CapabilityView> = {}): CapabilityView {
  const r = (reason: FeatureReason) => ({ available: false, reason })
  return { org: 'unreachable', orgCode: 'internal', user: 'not_consented', features: { offline_schedules: r('unreachable'), budget_usage: r('unreachable') }, ...over }
}

export interface VerifyResult {
  ok: boolean
  code?: string
}

export function createOauthConnection(deps: OauthConnectionDeps) {
  let settingsCache: { at: number; v: OauthSettings } | null = null
  let healthCache: { at: number; v: OauthHealth } | null = null

  const fresh = (c: { at: number } | null) => c !== null && deps.now() - c.at < CACHE_TTL_MS

  async function settings(email: string): Promise<OauthSettings> {
    if (fresh(settingsCache)) return settingsCache!.v
    const v = normalizeRead(await deps.readSettings(email))
    settingsCache = { at: deps.now(), v }
    return v
  }
  async function health(email: string): Promise<OauthHealth> {
    if (fresh(healthCache)) return healthCache!.v
    const v = await deps.readHealth(email)
    healthCache = { at: deps.now(), v }
    return v
  }
  // a reader that returns a wrong shape reads as "off", never as a crash
  const normalizeRead = (v: unknown): OauthSettings => (v && typeof v === 'object' && typeof (v as OauthSettings).enabled === 'boolean' ? normalizeOauthSettings(v) : structuredClone(DEFAULT_OAUTH_SETTINGS))

  function invalidate(): void {
    settingsCache = null
    healthCache = null
  }

  async function capability(email: string): Promise<CapabilityView> {
    try {
      const st = await settings(email)
      const supported = deps.supported
      const wanted = (f: Feature) => st.features[FEATURE_FLAG[f]] === true

      let org: OrgState
      let orgCode: string | undefined
      if (!st.enabled) org = 'disabled'
      else {
        const cfg = orgFromConfig(deps.env)
        if (cfg.state === 'not_configured') {
          org = 'not_configured'
          orgCode = cfg.code
        } else {
          const h = await health(email)
          const failedRecently = h.lastErrorAt !== null && deps.now() - h.lastErrorAt <= HEALTH_WINDOW_MS && (h.lastOkAt === null || h.lastOkAt < h.lastErrorAt)
          if (failedRecently) {
            org = 'unreachable'
            orgCode = h.lastErrorCode ?? 'internal'
          } else {
            org = 'ready'
            orgCode = h.lastOkAt === null ? 'unverified' : undefined
          }
        }
      }

      let user: UserState = 'not_consented'
      let userCode: string | undefined
      let grant: GrantView | null = null
      if (org === 'ready' && email) {
        grant = await deps.readGrant(email)
        if (grant) {
          user = grant.state
          userCode = grant.code
        }
      }

      const features = {} as CapabilityView['features']
      for (const f of FEATURES) {
        // the first failing link, in the fixed order
        let reason: FeatureReason
        if (!supported[FEATURE_FLAG[f]]) reason = 'unsupported'
        else if (org === 'disabled') reason = 'disabled'
        else if (!wanted(f)) reason = 'feature_off'
        else if (org === 'not_configured') reason = 'not_configured'
        else if (org === 'unreachable') reason = 'unreachable'
        else if (user === 'not_consented') reason = 'not_consented'
        else if (user === 'refused') reason = 'refused'
        else {
          const need = requestedScopes({ offlineSchedules: false, budgetUsage: false, [FEATURE_FLAG[f]]: true } as FeatureFlags)
          reason = need.every((s) => grant!.scopes.includes(s)) ? 'ok' : 'scope_missing'
        }
        features[f] = { available: reason === 'ok', reason }
      }
      const view: CapabilityView = { org, user, features }
      if (orgCode !== undefined) view.orgCode = orgCode
      if (userCode !== undefined) view.userCode = userCode
      if (grant?.sessionExpiresAt) view.sessionExpiresAt = grant.sessionExpiresAt
      return view
    } catch (e) {
      // the cause goes to the log by code only; a driver message can carry SQL or identifiers
      logger.warn(`oauth connection capability failed code=${typeof (e as { code?: unknown } | null)?.code === 'string' ? String((e as { code: string }).code).slice(0, 32) : 'unknown'}`)
      return offViews({ features: { offline_schedules: { available: false, reason: deps.supported.offlineSchedules ? 'unreachable' : 'unsupported' }, budget_usage: { available: false, reason: deps.supported.budgetUsage ? 'unreachable' : 'unsupported' } } })
    }
  }

  /** The only writer of health, called after every token-endpoint call. Never throws; a free-form code is stored as 'internal'. */
  async function reportTokenEndpoint(outcome: { ok: true } | { ok: false; code: string }): Promise<void> {
    try {
      if (outcome.ok) await deps.report(true, undefined)
      else await deps.report(false, safeCode(outcome.code))
    } catch {
      logger.warn('oauth connection health report failed')
    }
    invalidate()
  }

  /**
   * One token-endpoint call with the client credentials and a deliberately invalid authorization code (RFC 6749 §5.2): `invalid_grant`
   * (or, as live Databricks answers, 400 `invalid_request` "Invalid authorization code") means the client id is known, `invalid_client` means it is not (the integration was deleted or the id is wrong). Records the outcome as health and returns a fixed
   * code; the response body and the credentials are never returned or logged.
   */
  async function verify(redirectUri: string): Promise<VerifyResult> {
    if (orgFromConfig(deps.env).state !== 'ready' || !present(deps.env.DATABRICKS_HOST)) return { ok: false, code: 'not_configured' }
    const host = String(deps.env.DATABRICKS_HOST).trim().replace(/\/+$/, '')
    const base = /^https?:\/\//i.test(host) ? host : `https://${host}`
    let result: VerifyResult
    try {
      const res = await deps.fetch(`${base}/oidc/v1/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' }, // a public client: no Authorization header
        body: new URLSearchParams({ client_id: String(deps.env.OAUTH_CONNECTION_CLIENT_ID).trim(), grant_type: 'authorization_code', code: 'ai-prism-verify-invalid-code', redirect_uri: redirectUri }).toString(),
        signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS),
      })
      const body = (await res.json().catch(() => ({}))) as { error?: unknown; error_description?: unknown }
      const err = typeof body?.error === 'string' ? body.error : ''
      // read only to classify, never stored, logged or returned
      const desc = typeof body?.error_description === 'string' ? body.error_description.slice(0, 200) : ''
      if (res.status >= 500) result = { ok: false, code: 'http_5xx' }
      else if (err === 'invalid_client' || res.status === 401) result = { ok: false, code: 'invalid_client' }
      else if (err === 'invalid_grant') result = { ok: true }
      // live Databricks answers a known client with 400 invalid_request "Invalid authorization code" (no invalid_grant)
      else if (res.status === 400 && err === 'invalid_request' && /invalid\s+authorization\s+code/i.test(desc)) result = { ok: true }
      else if (/redirect/i.test(err) || (err === 'invalid_request' && /redirect/i.test(desc))) result = { ok: false, code: 'redirect_mismatch' }
      else result = { ok: false, code: 'internal' }
    } catch (e) {
      const name = (e as { name?: string } | null)?.name
      result = { ok: false, code: name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'network' }
    }
    await reportTokenEndpoint(result.ok ? { ok: true } : { ok: false, code: result.code! })
    return result
  }

  return { capability, reportTokenEndpoint, verify, invalidate, settings, health }
}

// ---- the process-wide instance ----

const realDeps = (): OauthConnectionDeps => ({
  env: process.env,
  supported: OAUTH_CONNECTION_SUPPORTED,
  readSettings: (email) => readSettingsAs(email, null),
  readHealth: (email) => readHealthAs(email, null),
  readGrant: async () => null, // T8 supplies the grant store
  report: (ok, code) => reportHealth(ok, ok ? null : (code ?? 'internal')),
  fetch: (...a) => fetch(...a),
  now: () => Date.now(),
})

let shared: ReturnType<typeof createOauthConnection> | null = null
const instance = () => (shared ??= createOauthConnection(realDeps()))

/** Never throws, never calls the network. */
export const capability = (email: string): Promise<CapabilityView> => instance().capability(email)
export const reportTokenEndpoint = (outcome: { ok: true } | { ok: false; code: string }): Promise<void> => instance().reportTokenEndpoint(outcome)
export const invalidateOauthConnection = (): void => instance().invalidate()
export const processOauthConnection = (): ReturnType<typeof createOauthConnection> => instance()
