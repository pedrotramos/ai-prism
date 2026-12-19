// The routes of the per-user OAuth of an `oauth2-user` A2A agent (design-agents §6.2, T11).
//
//   GET    /api/a2a/oauth                     { providers }  what the caller's agents need and whether she is connected (never a token or a url)
//   GET    /api/a2a/oauth/:provider/start     ?agent=a2a:<id>  302 to the provider (PKCE S256, sealed state) + the cookie that ties the flow to this browser
//   GET    /api/a2a/oauth/:provider/callback  the provider's return: one exchange, tokens stored encrypted, 302 back into the app: `/?a2a_oauth=ok|error…`
//   DELETE /api/a2a/oauth/:provider           Disconnect: the caller's row is deleted
//   GET    /api/admin/a2a-oauth-providers     the admin's provider config, with the redirect URI to register at the provider
//   PUT    /api/admin/a2a-oauth-providers/:id   upsert (a client secret only as a Unity Catalog reference)       audited: a2a_oauth_provider.upsert
//   DELETE /api/admin/a2a-oauth-providers/:id                                                                    audited: a2a_oauth_provider.delete
//
// Every route is behind auth; the admin ones also behind requireAdmin, and the actor is the authenticated admin, never a body field. The return from the
// provider is ALWAYS a redirect to a fixed same-origin path carrying a provider id and a code from a fixed set: no token, code, state or provider text
// is ever echoed, logged or put in a URL. The state cookie is HttpOnly, SameSite=Lax (the provider's return is a top-level GET), scoped to this path.
import { authed } from '../../../routes/authed.ts'
import type { Express, Request, RequestHandler, Response } from 'express'
import { auth as realAuth } from '../../../middleware/auth.ts'
import { requireAdmin as realRequireAdmin } from '../../../middleware/requireAdmin.ts'
import { ensureReady as realEnsureReady } from '../../../middleware/ensureReady.ts'
import { a2aConfig } from '../a2aGuard.ts'
import { OAuthError, PROVIDER_ID_RE, parseProviderInput } from '../a2aOauth.ts'
import type { OAuthProvider, OAuthService } from '../a2aOauth.ts'
import { createProviderStore, sharedOAuthService } from '../../../db/a2aOauthStore.ts'
import type { ProviderStore } from '../../../db/a2aOauthStore.ts'
import { createA2aStore } from '../agents/a2aSource.ts'
import type { CatalogEntry } from '../../../db/agentCatalog.ts'
import { logger } from '../../../log.ts'

export interface A2aOauthRouteDeps {
  auth?: RequestHandler
  requireAdmin?: RequestHandler
  ensureReady?: typeof realEnsureReady
  service?: OAuthService
  providers?: ProviderStore
  /** the catalog as the caller reads it (every user reads it) */
  catalog?: { entries(who: { email: string; token: string }): Promise<CatalogEntry[]> }
  cfg?: () => ReturnType<typeof a2aConfig>
}

const COOKIE = 'aip_a2a_oauth'
const COOKIE_PATH = '/api/a2a/oauth'
const COOKIE_MAX_AGE_S = 600
const AGENT_RE = /^a2a:([1-9][0-9]{0,14})$/
/** the refusals that happen BEFORE a return is proven to be this user's and this browser's: they never clear the nonce */
const UNBOUND: ReadonlySet<string> = new Set(['invalid_state', 'state_expired', 'state_mismatch'])
/** the only codes a return to the app can carry */
const RETURN_CODES: ReadonlySet<string> = new Set(['unknown_provider', 'not_configured', 'invalid_state', 'state_expired', 'state_mismatch', 'state_used', 'exchange_failed', 'denied'])
const code = (res: Response, status: number, c: string) => res.status(status).json({ error: c, code: c })

function cookieOf(req: Request, name: string): string {
  for (const part of String(req.headers.cookie ?? '').split(';')) {
    const i = part.indexOf('=')
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim().slice(0, 256)
  }
  return ''
}

export default function registerA2aOauthRoutes(app: Express, deps: A2aOauthRouteDeps = {}) {
  const auth = deps.auth ?? realAuth
  const requireAdmin = deps.requireAdmin ?? realRequireAdmin
  const ensureReady = deps.ensureReady ?? realEnsureReady
  const cfgOf = deps.cfg ?? (() => a2aConfig())
  let service = deps.service
  const svc = () => (service ??= sharedOAuthService())
  let providers = deps.providers
  const provs = () => (providers ??= createProviderStore())
  let catalog = deps.catalog
  const cat = () => (catalog ??= { entries: (w) => createA2aStore().entries(w) })
  const who = (req: Request) => ({ email: authed(req).email, token: authed(req).token })

  const guarded =
    (what: string, fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler =>
    async (req, res) => {
      try {
        await ensureReady(authed(req))
        await fn(req, res)
      } catch (e) {
        const c = (e as { code?: unknown })?.code
        logger.warn(`a2a oauth: ${what} failed (code=${typeof c === 'string' && /^[a-z_0-9]{1,40}$/.test(c) ? c : 'internal_error'})`) // the cause can carry a host or a path
        if (!res.headersSent) code(res, 500, 'internal_error')
      }
    }

  const secureCookie = () => /^https:/i.test(String(svc().redirectUri('x') ?? ''))
  const setNonce = (res: Response, nonce: string) =>
    res.append('Set-Cookie', `${COOKIE}=${nonce}; Max-Age=${COOKIE_MAX_AGE_S}; Path=${COOKIE_PATH}; HttpOnly; SameSite=Lax${secureCookie() ? '; Secure' : ''}`)
  const clearNonce = (res: Response) => res.append('Set-Cookie', `${COOKIE}=; Max-Age=0; Path=${COOKIE_PATH}; HttpOnly; SameSite=Lax${secureCookie() ? '; Secure' : ''}`)

  /** the enabled oauth2-user agents of one provider, as the caller reads the catalog */
  const agentsOf = async (req: Request) => (await cat().entries(who(req))).filter((e) => e.source === 'a2a' && e.enabled && e.authStrategy === 'oauth2-user' && e.providerId)

  app.get('/api/a2a/oauth', auth, guarded('list', async (req, res) => {
    const w = who(req)
    const [agents, known, mine] = await Promise.all([agentsOf(req), provs().list(w), svc().connections(w)])
    const byId = new Map(known.map((p) => [p.id, p]))
    const conn = new Map(mine.map((c) => [c.providerId, c]))
    // a provider no admin configured has nothing to connect to (unless the user still holds a connection to it, which she can then remove)
    const ids = new Set<string>([...agents.map((a) => a.providerId as string).filter((id) => byId.has(id)), ...mine.map((c) => c.providerId)])
    const out = [...ids].sort().map((id) => {
      const p = byId.get(id)
      const c = conn.get(id)
      return {
        id,
        displayName: p?.displayName ?? id,
        connected: !!c,
        expiresAt: c?.expiresAt ?? null,
        hasRefresh: c?.hasRefresh ?? false,
        scopes: c?.scopes ?? [],
        ...(p ? {} : { removed: true }),
        agents: agents.filter((a) => a.providerId === id).map((a) => ({ key: `a2a:${a.id}`, name: a.displayName })),
      }
    })
    res.setHeader('Cache-Control', 'private, no-store')
    res.json({ providers: out })
  }))

  app.get('/api/a2a/oauth/:provider/start', auth, guarded('start', async (req, res) => {
    const id = String(req.params.provider)
    if (!PROVIDER_ID_RE.test(id)) return code(res, 400, 'invalid_provider')
    let agentKey: string | null = null
    if (req.query.agent !== undefined) {
      const a = typeof req.query.agent === 'string' ? AGENT_RE.exec(req.query.agent) : null
      const hit = a ? (await agentsOf(req)).find((e) => e.id === Number(a[1]) && e.providerId === id) : null
      if (!hit) return code(res, 400, 'invalid_agent')
      agentKey = req.query.agent as string
    }
    try {
      const b = await svc().begin(who(req), id, agentKey)
      setNonce(res, b.nonce)
      res.setHeader('Cache-Control', 'private, no-store')
      res.setHeader('Referrer-Policy', 'no-referrer')
      res.redirect(302, b.url)
    } catch (e) {
      if (e instanceof OAuthError) return code(res, e.code === 'unknown_provider' ? 404 : 503, e.code)
      throw e
    }
  }))

  app.get('/api/a2a/oauth/:provider/callback', auth, guarded('callback', async (req, res) => {
    const id = String(req.params.provider)
    // `clear` is true ONLY for a return proven to be this user's and this browser's (the state opened, named her, matched the cookie nonce). Anything
    // else is a link anybody can make her browser follow (a top-level cross-site GET carries the cookie under SameSite=Lax): it gets the same redirect
    // but never touches the nonce of a flow she may have under way.
    const back = (status: 'ok' | 'error', provider: string, clear: boolean, c?: string) => {
      if (clear) clearNonce(res)
      res.setHeader('Cache-Control', 'private, no-store')
      res.setHeader('Referrer-Policy', 'no-referrer')
      const q = new URLSearchParams({ a2a_oauth: status, provider })
      if (c) q.set('code', RETURN_CODES.has(c) ? c : 'exchange_failed')
      res.redirect(302, `/?${q.toString()}`)
    }
    if (!PROVIDER_ID_RE.test(id)) return back('error', 'unknown', false, 'invalid_state')
    const nonce = cookieOf(req, COOKIE)
    // the provider turned the user down (or failed): its words are never read, only that it did, and only from a return that proves it is hers
    if (typeof req.query.error === 'string' && req.query.error) {
      let bound = true
      try {
        svc().checkReturn(who(req), { state: req.query.state, nonce, provider: id })
      } catch {
        bound = false
      }
      return back('error', id, bound, 'denied')
    }
    try {
      const r = await svc().complete(who(req), { code: req.query.code, state: req.query.state, nonce, provider: id })
      back('ok', r.providerId, true)
    } catch (e) {
      const c = e instanceof OAuthError ? e.code : 'exchange_failed'
      logger.warn(`a2a oauth: callback refused (provider=${id} code=${c})`)
      // a state that did not open, expired or is not hers/this browser's proves nothing: only a refusal AFTER the binding ends her flow
      back('error', id, !UNBOUND.has(c), c)
    }
  }))

  app.delete('/api/a2a/oauth/:provider', auth, guarded('disconnect', async (req, res) => {
    const id = String(req.params.provider)
    if (!PROVIDER_ID_RE.test(id)) return code(res, 400, 'invalid_provider')
    if (!(await svc().disconnect(who(req), id))) return code(res, 404, 'not_connected')
    res.status(204).end()
  }))

  // ---- the admin's providers -------------------------------------------------------------------------------------------------------------------

  const view = (p: OAuthProvider) => ({ ...p, redirectUri: svc().redirectUri(p.id) })

  app.get('/api/admin/a2a-oauth-providers', auth, requireAdmin, guarded('list providers', async (req, res) => {
    res.setHeader('Cache-Control', 'private, no-store')
    res.json({ providers: (await provs().list(who(req))).map(view), redirectConfigured: svc().redirectUri('x') !== null })
  }))

  app.put('/api/admin/a2a-oauth-providers/:id', auth, requireAdmin, guarded('save provider', async (req, res) => {
    const r = parseProviderInput(req.params.id, req.body, cfgOf())
    if (!r.ok) return code(res, 400, r.code)
    await provs().put(who(req), r.provider)
    res.json({ provider: view(r.provider) })
  }))

  app.delete('/api/admin/a2a-oauth-providers/:id', auth, requireAdmin, guarded('delete provider', async (req, res) => {
    const id = String(req.params.id)
    if (!PROVIDER_ID_RE.test(id)) return code(res, 400, 'invalid_provider')
    if (!(await provs().remove(who(req), id))) return code(res, 404, 'not_found')
    res.status(204).end()
  }))
}
