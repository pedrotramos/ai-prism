// agents-t11 (design-agents §6.2): the routes of the per-user OAuth of an `oauth2-user` A2A agent, run end to end against the loopback authorization server:
//   GET    /api/a2a/oauth                       the caller's connections, for the settings rows and the "Autorizar" card
//   GET    /api/a2a/oauth/:provider/start       ?agent=a2a:<id>  → 302 to the provider, PKCE S256, the state sealed and bound to the caller and to a cookie
//   GET    /api/a2a/oauth/:provider/callback    the provider's return: exchange once, store encrypted, 302 back into the app (never a token in a URL)
//   DELETE /api/a2a/oauth/:provider             Disconnect: the caller's row is deleted
//   GET/PUT/DELETE /api/admin/a2a-oauth-providers[/:id]   the admin's provider config (urls, client id, scopes, hostPatterns; a secret only as a UC reference)
//
//   node --test server/domains/agents/routes/a2aOauth.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import express from 'express'
import type { NextFunction, Request, Response } from 'express'
import type { AddressInfo } from 'node:net'
import { authed } from '../../../routes/authed.ts'
import registerA2aOauthRoutes from './a2aOauth.ts'
import { createOAuthService, openState } from '../a2aOauth.ts'
import { a2aConfig } from '../a2aGuard.ts'
import { ADMIN_MUTATION_ROUTES } from '../../../audit.ts'
import { JSON_ROUTE_LIMITS } from '../../../middleware/security.ts'
import { startOauthStub } from '../../../../tests/helpers/oauthStub.mjs'

const KEY = randomBytes(32)
const ADMIN = 'admin@example.com'
const ANA = 'ana@example.com'
const BIA = 'bia@example.com'
const cfg = a2aConfig({ A2A_ALLOW_INSECURE_LOCAL: '1' })

function fakeTokens() {
  const rows = new Map<string, any>()
  const used = new Set<string>() // the shared ledger of `state`
  let v = 0
  return {
    rows, used,
    async provider() { return null },
    async providers() { return [] },
    async getToken(w: any, id: string) { const r = rows.get(`${w.email}|${id}`); return r ? { ...r } : null },
    async saveToken(w: any, id: string, t: any) { rows.set(`${w.email}|${id}`, { version: `v${++v}`, accessToken: t.accessToken, refreshToken: t.refreshToken ?? null, expiresAt: t.expiresAt ?? null, scopes: t.scopes ?? [], hasRefresh: !!t.refreshToken, updatedAt: 1 }) },
    async deleteToken(w: any, id: string, o?: { ifVersion?: string }) { const r = rows.get(`${w.email}|${id}`); return !!r && (o?.ifVersion === undefined || r.version === o.ifVersion) && rows.delete(`${w.email}|${id}`) },
    async consumeState(_w: any, id: string) { if (used.has(id)) return false; used.add(id); return true },
    async connections(w: any) { return [...rows.entries()].filter(([k]) => k.startsWith(`${w.email}|`)).map(([k, x]) => ({ providerId: k.split('|')[1], expiresAt: x.expiresAt, scopes: x.scopes, hasRefresh: x.hasRefresh, updatedAt: x.updatedAt })) },
  }
}
function fakeProviders(initial: any[]) {
  const rows = new Map<string, any>(initial.map((p) => [p.id, p]))
  const calls: { fn: string; who: any }[] = []
  return {
    rows, calls,
    async list(who: any) { calls.push({ fn: 'list', who }); return [...rows.values()] },
    async get(who: any, id: string) { calls.push({ fn: 'get', who }); return rows.get(id) ?? null },
    async put(who: any, p: any) { calls.push({ fn: 'put', who }); rows.set(p.id, p) },
    async remove(who: any, id: string) { calls.push({ fn: 'remove', who }); return rows.delete(id) },
  }
}

const providerOf = (idp: any, over: Record<string, unknown> = {}) => ({
  id: 'crm', displayName: 'CRM', authorizeUrl: idp.authorizeUrl, tokenUrl: idp.tokenUrl, clientId: idp.clientId, scopes: ['read'], hostPatterns: ['api.crm.example.com'], clientSecretRef: null, clientAuth: 'post', ...over,
})
const agent = (over: Record<string, unknown> = {}) => ({ id: 3, source: 'a2a', slug: 'crm-agent', displayName: 'Agente do CRM', authStrategy: 'oauth2-user', providerId: 'crm', enabled: true, configStatus: 'ok', cardUrl: 'https://api.crm.example.com/card', cardPublic: {}, description: '', configErrorCode: null, createdAt: 1, updatedAt: 1, ...over })

async function boot(o: { agents?: any[]; withBase?: boolean; providerOver?: Record<string, unknown> } = {}) {
  const idp = await startOauthStub({})
  const tokens = fakeTokens()
  const providers = fakeProviders([providerOf(idp, o.providerOver)])
  const agents = o.agents ?? [agent(), agent({ id: 4, slug: 'off', enabled: false }), agent({ id: 5, slug: 'obo', authStrategy: 'databricks-obo', providerId: null }), agent({ id: 6, slug: 'other', providerId: 'other' })]
  let base = ''
  const service = createOAuthService({ store: { ...tokens, provider: (w: any, id: string) => providers.get(w, id), providers: (w: any) => providers.list(w) } as any, cfg: () => cfg, key: () => KEY, redirectBase: () => (o.withBase === false ? null : base) })
  const app = express()
  app.use(express.json())
  const auth = (req: Request, _res: Response, next: NextFunction) => { authed(req).email = req.header('x-user') ?? ANA; authed(req).token = 'dbx-not-a-secret'; next() }
  const requireAdmin = (req: Request, res: Response, next: NextFunction) => (authed(req).email === ADMIN ? next() : void res.status(403).json({ error: 'forbidden', code: 'forbidden' }))
  registerA2aOauthRoutes(app, { auth, requireAdmin, ensureReady: async () => {}, service, providers: providers as any, catalog: { entries: async () => agents } as any, cfg: () => cfg })
  const server = await new Promise<import('node:http').Server>((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const call = async (method: string, path: string, init: { user?: string; cookie?: string; body?: unknown } = {}) => {
    const r = await fetch(base + path, { method, redirect: 'manual', headers: { ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}), ...(init.user ? { 'x-user': init.user } : {}), ...(init.cookie ? { cookie: init.cookie } : {}) }, body: init.body === undefined ? undefined : JSON.stringify(init.body) })
    const text = await r.text()
    let body: any = null
    try { body = text ? JSON.parse(text) : null } catch { /* not json */ }
    return { status: r.status, body, text, headers: r.headers, location: r.headers.get('location'), cookie: (r.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; '), setCookie: r.headers.getSetCookie?.() ?? [] }
  }
  /** the whole browser round trip up to the callback URL the provider sends the user to */
  const toCallback = async (user = ANA, agentKey: string | null = 'a2a:3') => {
    const s = await call('GET', `/api/a2a/oauth/crm/start${agentKey ? `?agent=${agentKey}` : ''}`, { user })
    const a = await idp.approve(s.location as string)
    const back = new URL(a.location as string)
    return { start: s, path: back.pathname + back.search, cookie: s.cookie, code: back.searchParams.get('code') as string, state: back.searchParams.get('state') as string }
  }
  return { idp, tokens, providers, call, toCallback, base: () => base, close: async () => { await new Promise<void>((r) => (server.closeAllConnections(), server.close(() => r()))); await idp.close() } }
}

// ---- start -----------------------------------------------------------------------------------------------------------------------------------

test('start: 302 to the provider with PKCE S256, the app\'s own callback as the only redirect URI, and a cookie that ties it to this browser', async () => {
  const h = await boot()
  try {
    const s = await h.call('GET', '/api/a2a/oauth/crm/start?agent=a2a:3')
    assert.equal(s.status, 302)
    const u = new URL(s.location as string)
    assert.equal(`${u.origin}${u.pathname}`, h.idp.authorizeUrl)
    assert.equal(u.searchParams.get('code_challenge_method'), 'S256')
    assert.equal(u.searchParams.get('redirect_uri'), `${h.base()}/api/a2a/oauth/crm/callback`)
    const st = openState(u.searchParams.get('state') as string, KEY, Date.now())!
    assert.equal(st.email, ANA)
    assert.equal(st.agent, 'a2a:3')
    const cookie = s.setCookie.find((c) => c.startsWith('aip_a2a_oauth='))!
    assert.ok(cookie.includes(`aip_a2a_oauth=${st.nonce}`), 'the cookie holds the nonce of the state')
    assert.match(cookie, /HttpOnly/i)
    assert.match(cookie, /SameSite=Lax/i)
    assert.match(cookie, /Path=\/api\/a2a\/oauth/)
    assert.match(cookie, /Max-Age=\d+/)
    assert.match(String(s.headers.get('cache-control')), /no-store/)
    assert.equal(h.idp.requests.length, 0, 'starting asks the provider for nothing')
  } finally { await h.close() }
})

test('start: an unknown provider, a malformed or foreign agent, and an app with no public URL start nothing', async () => {
  const h = await boot()
  try {
    assert.equal((await h.call('GET', '/api/a2a/oauth/nope/start')).status, 404)
    assert.equal((await h.call('GET', '/api/a2a/oauth/CRM!/start')).status, 400)
    for (const bad of ['a2a:4', 'a2a:5', 'a2a:6', 'a2a:999', 'studio:3', 'x', 'a2a:3;x']) {
      const r = await h.call('GET', `/api/a2a/oauth/crm/start?agent=${encodeURIComponent(bad)}`)
      assert.equal(r.status, 400, bad)
      assert.equal(r.body.code, 'invalid_agent', bad)
    }
    assert.equal((await h.call('GET', '/api/a2a/oauth/crm/start')).status, 302, 'no agent is fine: the settings rows connect a provider')
  } finally { await h.close() }
  const none = await boot({ withBase: false })
  try {
    const r = await none.call('GET', '/api/a2a/oauth/crm/start')
    assert.equal(r.status, 503)
    assert.equal(r.body.code, 'not_configured')
  } finally { await none.close() }
})

// ---- the whole flow --------------------------------------------------------------------------------------------------------------------------

test('callback: the exchange happens once, the tokens are stored for the caller, and the answer is a same-origin redirect with no secret in it', async () => {
  const h = await boot()
  try {
    const f = await h.toCallback()
    const cb = await h.call('GET', f.path, { cookie: f.cookie })
    assert.equal(cb.status, 302)
    assert.equal(cb.location, '/?a2a_oauth=ok&provider=crm')
    assert.ok(cb.setCookie.some((c) => /^aip_a2a_oauth=;|Max-Age=0|Expires=Thu, 01 Jan 1970/i.test(c)), 'the cookie is cleared')
    const row = h.tokens.rows.get(`${ANA}|crm`)
    assert.equal(row.accessToken, h.idp.issued[0].access)
    assert.equal(h.tokens.rows.size, 1)
    for (const leak of [h.idp.issued[0].access, h.idp.issued[0].refresh, f.code, f.state]) assert.ok(!cb.text.includes(leak) && !String(cb.location).includes(leak) && !cb.setCookie.join(';').includes(leak), 'no secret in the response')
    // the single use: the same callback again exchanges nothing
    const again = await h.call('GET', f.path, { cookie: f.cookie })
    assert.equal(again.location, '/?a2a_oauth=error&provider=crm&code=state_used')
    assert.equal(h.idp.tokenRequests().length, 1)
  } finally { await h.close() }
})

test('callback: not this browser, not this user, a forged state, another provider path or a provider error: back to the app with a code, nothing exchanged', async () => {
  const h = await boot()
  try {
    const f = await h.toCallback()
    const wrong = async (path: string, init: { user?: string; cookie?: string }) => (await h.call('GET', path, init)).location
    assert.equal(await wrong(f.path, {}), '/?a2a_oauth=error&provider=crm&code=state_mismatch', 'no cookie: a link someone else started')
    assert.equal(await wrong(f.path, { cookie: 'aip_a2a_oauth=other' }), '/?a2a_oauth=error&provider=crm&code=state_mismatch')
    assert.equal(await wrong(f.path, { user: BIA, cookie: f.cookie }), '/?a2a_oauth=error&provider=crm&code=state_mismatch', 'bia cannot finish ana\'s flow')
    assert.equal(await wrong(`/api/a2a/oauth/crm/callback?code=${f.code}&state=forged`, { cookie: f.cookie }), '/?a2a_oauth=error&provider=crm&code=invalid_state')
    assert.equal(await wrong(`/api/a2a/oauth/crm/callback?state=${f.state}`, { cookie: f.cookie }), '/?a2a_oauth=error&provider=crm&code=invalid_state', 'no code')
    assert.equal(await wrong(`/api/a2a/oauth/crm/callback?error=access_denied&state=${f.state}`, { cookie: f.cookie }), '/?a2a_oauth=error&provider=crm&code=denied')
    assert.equal(await wrong(`/api/a2a/oauth/crm/callback?error=${encodeURIComponent('<script>alert(1)</script>')}`, { cookie: f.cookie }), '/?a2a_oauth=error&provider=crm&code=denied', 'the provider\'s words are never echoed')
    assert.equal(await wrong(`/api/a2a/oauth/OTHER/callback?code=${f.code}&state=${f.state}`, { cookie: f.cookie }), '/?a2a_oauth=error&provider=unknown&code=invalid_state')
    assert.equal(h.idp.tokenRequests().length, 0)
    assert.equal(h.tokens.rows.size, 0)
    // and the legitimate return still works afterwards: a refused attempt did not burn the state
    assert.equal((await h.call('GET', f.path, { cookie: f.cookie })).location, '/?a2a_oauth=ok&provider=crm')
  } finally { await h.close() }
})

test('callback: a cross-site provider error without matching state cannot clear the active browser nonce', async () => {
  const h = await boot()
  try {
    const f = await h.toCallback()
    const forged = await h.call('GET', '/api/a2a/oauth/crm/callback?error=access_denied', { cookie: f.cookie })
    assert.equal(forged.location, '/?a2a_oauth=error&provider=crm&code=denied')
    assert.equal(forged.setCookie.length, 0, 'an unbound callback must not clear the active nonce')
    assert.equal((await h.call('GET', f.path, { cookie: f.cookie })).location, '/?a2a_oauth=ok&provider=crm')
  } finally { await h.close() }
})

test('callback: nothing that is not bound to this user and this browser may clear the nonce (forged state, another user\'s flow, no code, a provider error with a valid state)', async () => {
  const h = await boot()
  try {
    const f = await h.toCallback()
    const cleared = async (path: string, init: { user?: string; cookie?: string }) => (await h.call('GET', path, init)).setCookie.length
    assert.equal(await cleared(`/api/a2a/oauth/crm/callback?code=${f.code}&state=forged`, { cookie: f.cookie }), 0, 'a forged state')
    assert.equal(await cleared(`/api/a2a/oauth/crm/callback?code=${f.code}&state=${f.state}`, { user: BIA, cookie: f.cookie }), 0, 'bia with ana\'s state')
    assert.equal(await cleared(`/api/a2a/oauth/crm/callback?code=${f.code}&state=${f.state}`, { cookie: 'aip_a2a_oauth=other' }), 0, 'another browser')
    assert.equal(await cleared(`/api/a2a/oauth/crm/callback?error=access_denied&state=forged`, { cookie: f.cookie }), 0, 'a provider error with a forged state')
    assert.equal(await cleared(`/api/a2a/oauth/crm/callback?error=access_denied&state=${f.state}`, { user: BIA, cookie: f.cookie }), 0, 'a provider error of another user\'s flow')
    // the owner's own return is the one that clears it: a refusal by the provider with HER state in HER browser ends HER flow
    assert.equal(await cleared(`/api/a2a/oauth/crm/callback?error=access_denied&state=${f.state}`, { cookie: f.cookie }), 1, 'her own provider error')
    // and every refused attempt above left the flow alive
    const g = await h.toCallback()
    for (const bad of [`code=${g.code}&state=forged`, 'error=access_denied']) await h.call('GET', `/api/a2a/oauth/crm/callback?${bad}`, { cookie: g.cookie })
    assert.equal((await h.call('GET', g.path, { cookie: g.cookie })).location, '/?a2a_oauth=ok&provider=crm')
  } finally { await h.close() }
})

test('callback: a provider that refuses the exchange is a code, and nothing is stored', async () => {
  const h = await boot()
  try {
    h.idp.scenario = 'http500'
    const f = await h.toCallback()
    const cb = await h.call('GET', f.path, { cookie: f.cookie })
    assert.equal(cb.location, '/?a2a_oauth=error&provider=crm&code=exchange_failed')
    assert.equal(h.tokens.rows.size, 0)
  } finally { await h.close() }
})

// ---- connections -----------------------------------------------------------------------------------------------------------------------------

test('list: the providers the caller\'s agents need and whether she is connected, never a token', async () => {
  const h = await boot()
  try {
    let r = await h.call('GET', '/api/a2a/oauth')
    assert.equal(r.status, 200)
    assert.deepEqual(r.body.providers.map((p: any) => ({ id: p.id, name: p.displayName, connected: p.connected, agents: p.agents })), [
      { id: 'crm', name: 'CRM', connected: false, agents: [{ key: 'a2a:3', name: 'Agente do CRM' }] },
    ])
    const f = await h.toCallback()
    await h.call('GET', f.path, { cookie: f.cookie })
    r = await h.call('GET', '/api/a2a/oauth')
    assert.equal(r.body.providers[0].connected, true)
    assert.equal(typeof r.body.providers[0].expiresAt, 'number')
    assert.equal(r.body.providers[0].hasRefresh, true)
    assert.ok(!r.text.includes(h.idp.issued[0].access) && !r.text.includes(h.idp.issued[0].refresh) && !/authorizeUrl|tokenUrl|clientId|hostPatterns/.test(r.text), 'no token and no provider config for a user')
    assert.match(String(r.headers.get('cache-control')), /no-store/)
    // another person is not connected
    assert.equal((await h.call('GET', '/api/a2a/oauth', { user: BIA })).body.providers[0].connected, false)
  } finally { await h.close() }
})

test('list: a connection whose provider an admin removed still shows, so the user can disconnect it', async () => {
  const h = await boot()
  try {
    const f = await h.toCallback()
    await h.call('GET', f.path, { cookie: f.cookie })
    h.providers.rows.delete('crm')
    const r = await h.call('GET', '/api/a2a/oauth')
    assert.deepEqual(r.body.providers.map((p: any) => [p.id, p.connected, p.removed === true]), [['crm', true, true]])
  } finally { await h.close() }
})

test('disconnect: deletes the caller\'s row and only hers', async () => {
  const h = await boot()
  try {
    const a = await h.toCallback(ANA)
    await h.call('GET', a.path, { cookie: a.cookie })
    const b = await h.toCallback(BIA)
    await h.call('GET', b.path, { cookie: b.cookie, user: BIA })
    assert.equal(h.tokens.rows.size, 2)
    assert.equal((await h.call('DELETE', '/api/a2a/oauth/crm', { user: ANA })).status, 204)
    assert.deepEqual([...h.tokens.rows.keys()], [`${BIA}|crm`])
    assert.equal((await h.call('DELETE', '/api/a2a/oauth/crm', { user: ANA })).status, 404, 'nothing left to disconnect')
    assert.equal((await h.call('DELETE', '/api/a2a/oauth/CRM!', { user: ANA })).status, 400)
    assert.equal(h.tokens.rows.size, 1)
  } finally { await h.close() }
})

// ---- the admin's provider config -------------------------------------------------------------------------------------------------------------

test('admin providers: admin-only, validated, audited by the store, and the redirect URI to register is shown', async () => {
  const h = await boot()
  try {
    for (const [m, p, body] of [['GET', '/api/admin/a2a-oauth-providers'], ['PUT', '/api/admin/a2a-oauth-providers/crm', { displayName: 'x' }], ['DELETE', '/api/admin/a2a-oauth-providers/crm']] as const) {
      assert.equal((await h.call(m, p, { user: ANA, body })).status, 403, `${m} ${p}`)
    }
    assert.equal(h.providers.calls.length, 0, 'a refused caller touches no store')

    const list = await h.call('GET', '/api/admin/a2a-oauth-providers', { user: ADMIN })
    assert.equal(list.status, 200)
    assert.equal(list.body.providers[0].id, 'crm')
    assert.equal(list.body.providers[0].redirectUri, `${h.base()}/api/a2a/oauth/crm/callback`)

    const put = await h.call('PUT', '/api/admin/a2a-oauth-providers/crm2', { user: ADMIN, body: { displayName: 'CRM 2', authorizeUrl: h.idp.authorizeUrl, tokenUrl: h.idp.tokenUrl, clientId: 'c', scopes: ['a'], hostPatterns: ['api.crm.example.com'] } })
    assert.equal(put.status, 200)
    assert.equal(put.body.provider.id, 'crm2')
    assert.equal(h.providers.rows.get('crm2').clientAuth, 'post')
    assert.equal(h.providers.calls.find((c) => c.fn === 'put')!.who.email, ADMIN, 'the actor is the authenticated admin')

    const bad = await h.call('PUT', '/api/admin/a2a-oauth-providers/crm3', { user: ADMIN, body: { displayName: 'x', authorizeUrl: 'http://x.example.com', tokenUrl: h.idp.tokenUrl, clientId: 'c', scopes: [], hostPatterns: ['api.crm.example.com'] } })
    assert.equal(bad.status, 400)
    assert.equal(bad.body.code, 'invalid_authorize_url')
    assert.equal(h.providers.rows.has('crm3'), false)

    const secret = await h.call('PUT', '/api/admin/a2a-oauth-providers/crm4', { user: ADMIN, body: { displayName: 'x', authorizeUrl: h.idp.authorizeUrl, tokenUrl: h.idp.tokenUrl, clientId: 'c', scopes: [], hostPatterns: ['api.crm.example.com'], clientSecret: 'plaintext' } })
    assert.equal(secret.status, 400)
    assert.equal(secret.body.code, 'secret_value_refused')
    assert.ok(!secret.text.includes('plaintext'))

    assert.equal((await h.call('DELETE', '/api/admin/a2a-oauth-providers/crm2', { user: ADMIN })).status, 204)
    assert.equal((await h.call('DELETE', '/api/admin/a2a-oauth-providers/crm2', { user: ADMIN })).status, 404)
  } finally { await h.close() }
})

test('the admin write routes are audited and every write route has a JSON body class', () => {
  assert.equal(ADMIN_MUTATION_ROUTES['PUT /api/admin/a2a-oauth-providers/:id'], 'a2a_oauth_provider.upsert')
  assert.equal(ADMIN_MUTATION_ROUTES['DELETE /api/admin/a2a-oauth-providers/:id'], 'a2a_oauth_provider.delete')
  const limits = JSON.stringify(JSON_ROUTE_LIMITS)
  for (const p of ['PUT /api/admin/a2a-oauth-providers/:id', 'DELETE /api/admin/a2a-oauth-providers/:id', 'DELETE /api/a2a/oauth/:provider']) assert.ok(limits.includes(p.split(' ')[1]!), p)
})
