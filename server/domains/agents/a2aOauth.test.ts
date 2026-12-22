// agents-t11 (design-agents §8 T11, §6.6, D52): the per-user OAuth of an `oauth2-user` A2A agent, driven against a loopback authorization server
// (tests/helpers/oauthStub.mjs) through the real guard. What is pinned:
//   - PKCE S256, a `state` that is sealed (the verifier never rides in the clear), bound to the user's email and the browser's cookie nonce,
//     single use and short-lived; the redirect URI is the app's own callback and nothing else;
//   - tokens are stored through the encrypted store, refreshed before they expire (one refresh for concurrent calls, a rotated refresh token kept),
//     and a refresh the IdP refuses disconnects the user (auth_required, row deleted) while a transient failure keeps the row;
//   - the token is offered ONLY to the provider's hostPatterns;
//   - no token, code or verifier in an error, a log line or a response.
//
//   node --test server/domains/agents/a2aOauth.test.ts
import test, { describe } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { a2aConfig } from './a2aGuard.ts'
import { logger } from '../../log.ts'
import { createOAuthService, newPkce, openState, parseProviderInput, providerAllowUrl, sealState } from './a2aOauth.ts'
import { startOauthStub } from '../../../tests/helpers/oauthStub.mjs'
import http from 'node:http'
const KEY = randomBytes(32)
const BASE = 'https://prism.example.com'
const cfg = a2aConfig({ A2A_ALLOW_INSECURE_LOCAL: '1' })
const ANA = { email: 'ana@example.com', token: 'dbx-not-a-secret' }
const BIA = { email: 'bia@example.com', token: 'dbx-not-a-secret' }
const b64url = (b: Buffer) => b.toString('base64url')

const providerOf = (idp: any, over: Record<string, unknown> = {}) => ({
  id: 'crm', displayName: 'CRM', authorizeUrl: idp.authorizeUrl, tokenUrl: idp.tokenUrl, clientId: idp.clientId, scopes: ['read', 'offline_access'],
  hostPatterns: ['api.crm.example.com'], clientSecretRef: null, clientAuth: 'post', ...over,
})

/** The store as the service sees it, with the two shared things a real database gives every replica: versioned rows and the state ledger. */
function fakeStore(providers: any[], shared = { used: new Set<string>() }) {
  const tokens = new Map<string, any>()
  const calls: string[] = []
  let v = 0
  const k = (w: any, p: string) => `${w.email}|${p}`
  return {
    tokens, calls, shared,
    async provider(_w: any, id: string) { return providers.find((p) => p.id === id) ?? null },
    async providers() { return providers },
    async getToken(w: any, id: string) { calls.push(`get:${w.email}`); const t = tokens.get(k(w, id)); return t ? { ...t } : null },
    async saveToken(w: any, id: string, t: any) {
      calls.push(`save:${w.email}`)
      const prev = tokens.get(k(w, id))
      tokens.set(k(w, id), { version: `v${++v}`, accessToken: t.accessToken, refreshToken: t.refreshToken ?? prev?.refreshToken ?? null, expiresAt: t.expiresAt ?? null, scopes: t.scopes ?? [], subject: t.subject })
    },
    async deleteToken(w: any, id: string, o?: { ifVersion?: string }) {
      calls.push(`delete:${w.email}`)
      const t = tokens.get(k(w, id))
      if (!t || (o?.ifVersion !== undefined && t.version !== o.ifVersion)) return false
      return tokens.delete(k(w, id))
    },
    async consumeState(_w: any, id: string) { calls.push('consume'); if (shared.used.has(id)) return false; shared.used.add(id); return true },
    async connections() { return [] },
  }
}

async function harness(o: { idp?: Record<string, unknown>; provider?: Record<string, unknown>; secrets?: any } = {}) {
  const idp = await startOauthStub(o.idp ?? {})
  const store = fakeStore([providerOf(idp, o.provider)])
  const clock = { t: 1_800_000_000_000 }
  const svc = createOAuthService({ store: store as any, secrets: o.secrets, cfg: () => cfg, key: () => KEY, now: () => clock.t, redirectBase: () => BASE })
  /** the user's browser: begin → authorization page → callback parameters */
  const authorize = async (who = ANA, agent: string | null = 'a2a:3') => {
    const b = await svc.begin(who, 'crm', agent)
    const r = await idp.approve(b.url)
    const back = new URL(r.location as string)
    return { ...b, code: back.searchParams.get('code') as string, state: back.searchParams.get('state') as string, back }
  }
  return { idp, store, svc, clock, authorize, close: () => idp.close() }
}

// ---- PKCE and the sealed state ---------------------------------------------------------------------------------------------------------------

test('PKCE: an unguessable verifier of the RFC 7636 alphabet and S256 of it as the challenge', () => {
  const a = newPkce()
  const b = newPkce()
  assert.match(a.verifier, /^[A-Za-z0-9\-._~]{43,128}$/)
  assert.equal(a.challenge, b64url(createHash('sha256').update(a.verifier).digest()))
  assert.notEqual(a.verifier, b.verifier)
})

test('state: sealed (no verifier or email in the clear), one user, expires, and any change refuses it', () => {
  const p = newPkce()
  const now = 1_000_000
  const s = sealState({ email: 'ana@example.com', provider: 'crm', agent: 'a2a:3', verifier: p.verifier, nonce: 'n-1' }, KEY, now)
  const clear = Buffer.from(s, 'base64url').toString('latin1') + s
  assert.ok(!clear.includes(p.verifier) && !clear.includes('ana@example.com'), 'nothing readable rides in the state')
  const back = openState(s, KEY, now + 1000)
  assert.deepEqual({ email: back?.email, provider: back?.provider, agent: back?.agent, verifier: back?.verifier, nonce: back?.nonce }, { email: 'ana@example.com', provider: 'crm', agent: 'a2a:3', verifier: p.verifier, nonce: 'n-1' })
  assert.equal(openState(s, KEY, now + 11 * 60_000), null, 'ten minutes at most')
  assert.equal(openState(s, randomBytes(32), now), null, 'another key')
  const i = Math.floor(s.length / 2)
  assert.equal(openState(s.slice(0, i) + (s[i] === 'A' ? 'B' : 'A') + s.slice(i + 1), KEY, now), null, 'tampered')
  assert.equal(openState('', KEY, now), null)
  assert.equal(openState('x'.repeat(5000), KEY, now), null)
})

// ---- the provider an admin configures --------------------------------------------------------------------------------------------------------

const good = { displayName: 'CRM', authorizeUrl: 'https://login.example.com/authorize', tokenUrl: 'https://login.example.com/token', clientId: 'prism', scopes: ['read'], hostPatterns: ['api.crm.example.com', '*.agents.example.com'] }

test('provider config: a valid one is normalised, every bad field answers its own code', () => {
  const ok = parseProviderInput('crm', good, cfg)
  assert.equal(ok.ok, true)
  if (ok.ok) assert.deepEqual({ id: ok.provider.id, clientAuth: ok.provider.clientAuth, secret: ok.provider.clientSecretRef, scopes: ok.provider.scopes }, { id: 'crm', clientAuth: 'post', secret: null, scopes: ['read'] })
  const bad = (id: unknown, over: Record<string, unknown>) => { const r = parseProviderInput(id, { ...good, ...over }, cfg); return r.ok ? 'ok' : r.code }
  assert.equal(bad('CRM!', {}), 'invalid_provider_id')
  assert.equal(bad('crm', { displayName: '' }), 'invalid_display_name')
  assert.equal(bad('crm', { authorizeUrl: 'http://login.example.com/authorize' }), 'invalid_authorize_url', 'https only (loopback only under the test flag)')
  assert.equal(bad('crm', { authorizeUrl: 'https://u:p@login.example.com/a' }), 'invalid_authorize_url', 'no userinfo')
  assert.equal(bad('crm', { authorizeUrl: 'https://login.example.com/a#frag' }), 'invalid_authorize_url')
  assert.equal(bad('crm', { authorizeUrl: 'https://169.254.169.254/a' }), 'invalid_authorize_url', 'the guard refuses a metadata address')
  assert.equal(bad('crm', { tokenUrl: 'ftp://x/y' }), 'invalid_token_url')
  assert.equal(bad('crm', { clientId: '' }), 'invalid_client_id')
  assert.equal(bad('crm', { clientId: 'a b' }), 'invalid_client_id')
  assert.equal(bad('crm', { scopes: 'read' }), 'invalid_scopes')
  assert.equal(bad('crm', { scopes: ['re ad'] }), 'invalid_scopes', 'a scope is one token')
  assert.equal(bad('crm', { hostPatterns: [] }), 'invalid_host_patterns', 'a token with no audience is never sent')
  for (const p of ['*', '*.com', 'https://api.example.com', 'api.example.com/..', '*.*.example.com', 'a b.example.com', 'user@api.example.com']) assert.equal(bad('crm', { hostPatterns: [p] }), 'invalid_host_patterns', p)
  assert.equal(bad('crm', { clientSecretRef: 'not a ref' }), 'invalid_secret_ref')
  assert.equal(bad('crm', { clientSecretRef: 'main.agents.crm_secret' }), 'ok')
  assert.equal(bad('crm', { clientAuth: 'digest' }), 'invalid_client_auth')
  assert.equal(parseProviderInput('crm', null, cfg).ok, false)
})

test('provider hosts: the token is offered to the configured hosts and to no other', () => {
  const allow = providerAllowUrl({ hostPatterns: ['api.crm.example.com', '*.agents.example.com'] })
  const yes = (u: string) => allow(new URL(u))
  assert.ok(yes('https://api.crm.example.com/rpc'))
  assert.ok(yes('https://eu.agents.example.com/rpc'))
  assert.ok(!yes('https://crm.example.com/rpc'))
  assert.ok(!yes('https://api.crm.example.com.evil.com/rpc'))
  assert.ok(!yes('https://evil.com/?u=api.crm.example.com'))
  assert.ok(!yes('https://evil.com/api.crm.example.com'))
  assert.ok(!yes('http://api.crm.example.com/rpc'), 'https only')
  assert.ok(!yes('https://api.crm.example.com:8443/rpc'), 'the default port only')
  assert.ok(!yes('https://user:pw@api.crm.example.com/rpc'))
  assert.ok(!yes('https://agents.example.com/rpc'), 'a wildcard needs a label')
  assert.ok(!yes('https://login.example.com/token'), 'the IdP itself is not an audience unless listed')
})

// ---- authorization ---------------------------------------------------------------------------------------------------------------------------

test('begin: the authorization URL carries PKCE S256, the fixed redirect URI, the scopes and a sealed state, and never the verifier', async () => {
  const h = await harness()
  try {
    const b = await h.svc.begin(ANA, 'crm', 'a2a:3')
    const u = new URL(b.url)
    assert.equal(`${u.origin}${u.pathname}`, h.idp.authorizeUrl)
    assert.equal(u.searchParams.get('response_type'), 'code')
    assert.equal(u.searchParams.get('client_id'), h.idp.clientId)
    assert.equal(u.searchParams.get('redirect_uri'), `${BASE}/api/a2a/oauth/crm/callback`)
    assert.equal(u.searchParams.get('scope'), 'read offline_access')
    assert.equal(u.searchParams.get('code_challenge_method'), 'S256')
    const st = openState(u.searchParams.get('state') as string, KEY, h.clock.t)!
    assert.equal(st.email, 'ana@example.com')
    assert.equal(st.nonce, b.nonce)
    assert.equal(u.searchParams.get('code_challenge'), b64url(createHash('sha256').update(st.verifier).digest()))
    assert.ok(!b.url.includes(st.verifier), 'the verifier never leaves the server in the clear')
    assert.equal(h.idp.requests.length, 0, 'begin talks to nobody')
  } finally { await h.close() }
})

test('begin: an unknown provider, or an app with no public URL to come back to, starts nothing', async () => {
  const h = await harness()
  try {
    await assert.rejects(h.svc.begin(ANA, 'nope', null), { code: 'unknown_provider' })
    const noBase = createOAuthService({ store: h.store as any, cfg: () => cfg, key: () => KEY, redirectBase: () => null })
    await assert.rejects(noBase.begin(ANA, 'crm', null), { code: 'not_configured' })
    const noKey = createOAuthService({ store: h.store as any, cfg: () => cfg, key: () => { throw new Error('A2A_TOKEN_ENC_KEY must be set') }, redirectBase: () => BASE })
    await assert.rejects(noKey.begin(ANA, 'crm', null), { code: 'not_configured' })
  } finally { await h.close() }
})

test('complete: the code is exchanged with the verifier, the tokens are stored for THIS user, and the IdP saw client authentication', async () => {
  const h = await harness()
  try {
    const a = await h.authorize()
    const r = await h.svc.complete(ANA, { code: a.code, state: a.state, nonce: a.nonce })
    assert.deepEqual(r, { providerId: 'crm', agentKey: 'a2a:3' })
    const saved = h.store.tokens.get('ana@example.com|crm')
    assert.equal(saved.accessToken, h.idp.issued[0].access)
    assert.equal(saved.refreshToken, h.idp.issued[0].refresh)
    assert.equal(saved.expiresAt, h.clock.t + 3600_000)
    assert.deepEqual(saved.scopes, ['read', 'offline_access'])
    assert.equal(saved.subject, 'subject-123', 'the subject comes from the id_token (hashed by the store)')
    assert.equal(h.store.tokens.size, 1)
    const t = h.idp.tokenRequests()
    assert.equal(t.length, 1)
    assert.equal(t[0].form.grant_type, 'authorization_code')
    assert.equal(t[0].form.redirect_uri, `${BASE}/api/a2a/oauth/crm/callback`)
    assert.ok(t[0].form.code_verifier.length >= 43)
  } finally { await h.close() }
})

test('complete: client authentication is the configured one (a UC secret reference read at call time; basic or form), never stored', async () => {
  const SECRET = `cs_${randomBytes(8).toString('hex')}`
  for (const clientAuth of ['post', 'basic']) {
    const reads: string[] = []
    const secrets = { async read(ref: string) { reads.push(ref); return SECRET }, async check() {}, invalidate() {}, size: () => 0 }
    const h = await harness({ idp: { clientSecret: SECRET }, provider: { clientSecretRef: 'main.agents.crm_secret', clientAuth }, secrets })
    try {
      const a = await h.authorize()
      await h.svc.complete(ANA, { code: a.code, state: a.state, nonce: a.nonce })
      assert.deepEqual(reads, ['main.agents.crm_secret'])
      const req = h.idp.tokenRequests()[0]
      if (clientAuth === 'basic') { assert.match(req.headers.authorization, /^Basic /); assert.equal(req.form.client_secret, undefined) } else assert.equal(req.form.client_secret, SECRET)
      assert.ok(!JSON.stringify([...h.store.tokens.values()]).includes(SECRET), 'the client secret is not part of what is stored')
    } finally { await h.close() }
  }
})

test('complete refuses a state that is not exactly this user\'s, this browser\'s, fresh and unused, and the IdP is never called for it', async () => {
  const h = await harness()
  try {
    const a = await h.authorize()
    const attempt = (who: any, over: Record<string, unknown> = {}) => h.svc.complete(who, { code: a.code, state: a.state, nonce: a.nonce, ...over })
    await assert.rejects(attempt(BIA), { code: 'state_mismatch' }) // another person completes ana's flow
    await assert.rejects(attempt(ANA, { nonce: 'another-browser' }), { code: 'state_mismatch' })
    await assert.rejects(attempt(ANA, { nonce: '' }), { code: 'state_mismatch' }) // no cookie
    await assert.rejects(attempt(ANA, { state: `${a.state.slice(0, -2)}xx` }), { code: 'invalid_state' })
    await assert.rejects(attempt(ANA, { state: 'garbage' }), { code: 'invalid_state' })
    await assert.rejects(attempt(ANA, { code: '' }), { code: 'invalid_state' })
    assert.equal(h.idp.tokenRequests().length, 0, 'nothing was sent to the IdP')
    assert.equal(h.store.tokens.size, 0)
    // fresh, right user, right browser: it works exactly once
    await attempt(ANA)
    await assert.rejects(attempt(ANA), { code: 'state_used' })
    assert.equal(h.idp.tokenRequests().length, 1)
    // and a state past its time is refused
    const late = await h.authorize()
    h.clock.t += 11 * 60_000
    await assert.rejects(h.svc.complete(ANA, { code: late.code, state: late.state, nonce: late.nonce }), { code: 'state_expired' })
  } finally { await h.close() }
})

test('complete: a failed exchange is a code only, with no token, code, verifier or secret in the error, the logs or the store', async () => {
  const h = await harness({ idp: { scenario: 'http500' } })
  const lines: string[] = []
  const orig = { w: logger.warn, e: logger.error, i: logger.info }
  for (const k of ['warn', 'error', 'info'] as const) (logger as any)[k] = (...a: unknown[]) => void lines.push(a.map(String).join(' '))
  try {
    const a = await h.authorize()
    const err: any = await h.svc.complete(ANA, { code: a.code, state: a.state, nonce: a.nonce }).then(() => null, (e: unknown) => e)
    assert.equal(err?.code, 'exchange_failed')
    const text = [String(err?.message), JSON.stringify(err), ...lines].join('\n')
    for (const leak of [a.code, a.state, a.nonce, KEY.toString('base64')]) assert.ok(!text.includes(leak), 'no sensitive value in the failure')
    assert.equal(h.store.tokens.size, 0)
  } finally { Object.assign(logger, { warn: orig.w, error: orig.e, info: orig.i }); await h.close() }
})

test('complete: a token response that is not a bearer token, or not JSON, stores nothing', async () => {
  const h = await harness({ idp: { scenario: 'badjson' } })
  try {
    const a = await h.authorize()
    await assert.rejects(h.svc.complete(ANA, { code: a.code, state: a.state, nonce: a.nonce }), { code: 'exchange_failed' })
    assert.equal(h.store.tokens.size, 0)
  } finally { await h.close() }
})

// ---- the token at call time ------------------------------------------------------------------------------------------------------------------

async function connected(h: Awaited<ReturnType<typeof harness>>) {
  const a = await h.authorize()
  await h.svc.complete(ANA, { code: a.code, state: a.state, nonce: a.nonce })
  return h.idp.issued[0]
}

test('accessFor: a valid token is returned as is, with an audience of exactly the provider\'s hosts, and the IdP is not called', async () => {
  const h = await harness()
  try {
    const t = await connected(h)
    const before = h.idp.requests.length
    const a = await h.svc.accessFor(ANA, 'crm')
    assert.equal(a.token, t.access)
    assert.deepEqual(a.secrets, [t.access])
    assert.ok(a.allowUrl(new URL('https://api.crm.example.com/rpc')))
    assert.ok(!a.allowUrl(new URL('https://evil.example.com/rpc')))
    assert.ok(!a.allowUrl(new URL(h.idp.tokenUrl)), 'not even the IdP')
    assert.equal(h.idp.requests.length, before)
  } finally { await h.close() }
})

test('accessFor: nothing stored, or a provider an admin removed, is auth_required with its reason (and never the IdP)', async () => {
  const h = await harness()
  try {
    await assert.rejects(h.svc.accessFor(ANA, 'crm'), { code: 'auth_required', reason: 'oauth_not_connected' })
    await assert.rejects(h.svc.accessFor(ANA, 'gone'), { code: 'auth_required', reason: 'oauth_provider_missing' })
    assert.equal(h.idp.requests.length, 0)
  } finally { await h.close() }
})

test('accessFor: a token about to expire is refreshed first, the new one is stored and a rotated refresh token replaces the old', async () => {
  const h = await harness({ idp: { expiresIn: 3600 } })
  try {
    const first = await connected(h)
    h.clock.t += 3600_000 - 30_000 // inside the one-minute margin
    const a = await h.svc.accessFor(ANA, 'crm')
    assert.notEqual(a.token, first.access)
    const rt = h.idp.tokenRequests().at(-1)
    assert.equal(rt.form.grant_type, 'refresh_token')
    assert.equal(rt.form.refresh_token, first.refresh)
    const saved = h.store.tokens.get('ana@example.com|crm')
    assert.equal(saved.accessToken, a.token)
    assert.equal(saved.refreshToken, h.idp.issued.at(-1).refresh)
    assert.notEqual(saved.refreshToken, first.refresh)
    assert.equal(saved.expiresAt, h.clock.t + 3600_000)
    // and the next call within validity does not refresh again
    const n = h.idp.tokenRequests().length
    await h.svc.accessFor(ANA, 'crm')
    assert.equal(h.idp.tokenRequests().length, n)
  } finally { await h.close() }
})

test('accessFor: concurrent calls share ONE refresh', async () => {
  const h = await harness()
  try {
    await connected(h)
    h.clock.t += 3600_000 + 1
    const all = await Promise.all(Array.from({ length: 6 }, () => h.svc.accessFor(ANA, 'crm')))
    assert.equal(new Set(all.map((a) => a.token)).size, 1)
    assert.equal(h.idp.tokenRequests().filter((r: any) => r.form.grant_type === 'refresh_token').length, 1)
  } finally { await h.close() }
})

test('accessFor: a token with no expiry is used until the remote refuses it', async () => {
  const h = await harness({ idp: { scenario: 'no_expiry' } })
  try {
    const t = await connected(h)
    h.clock.t += 365 * 86_400_000
    assert.equal((await h.svc.accessFor(ANA, 'crm')).token, t.access)
    assert.equal(h.idp.tokenRequests().length, 1)
  } finally { await h.close() }
})

test('accessFor: a refresh the IdP refuses (revoked) disconnects the user: row deleted, auth_required oauth_expired', async () => {
  const h = await harness()
  try {
    await connected(h)
    h.idp.scenario = 'revoked'
    h.clock.t += 3600_001
    await assert.rejects(h.svc.accessFor(ANA, 'crm'), { code: 'auth_required', reason: 'oauth_expired' })
    assert.equal(h.store.tokens.size, 0)
    await assert.rejects(h.svc.accessFor(ANA, 'crm'), { code: 'auth_required', reason: 'oauth_not_connected' })
  } finally { await h.close() }
})

test('accessFor: an expired token with no refresh token cannot be renewed: auth_required, row deleted', async () => {
  const h = await harness()
  try {
    await connected(h)
    h.store.tokens.get('ana@example.com|crm').refreshToken = null
    h.clock.t += 3600_001
    await assert.rejects(h.svc.accessFor(ANA, 'crm'), { code: 'auth_required', reason: 'oauth_expired' })
    assert.equal(h.store.tokens.size, 0)
  } finally { await h.close() }
})

test('accessFor: an IdP that is down is unavailable and the connection is kept', async () => {
  const h = await harness()
  try {
    await connected(h)
    h.idp.scenario = 'http500'
    h.clock.t += 3600_001
    await assert.rejects(h.svc.accessFor(ANA, 'crm'), { code: 'unavailable' })
    assert.equal(h.store.tokens.size, 1, 'a hiccup does not disconnect anyone')
  } finally { await h.close() }
})

test('accessFor reads only THIS user\'s row', async () => {
  const h = await harness()
  try {
    await connected(h)
    await assert.rejects(h.svc.accessFor(BIA, 'crm'), { code: 'auth_required', reason: 'oauth_not_connected' })
    assert.ok(h.store.calls.every((c) => !c.endsWith('bia@example.com') || c.startsWith('get:')), 'bia only ever read her own (empty) row')
  } finally { await h.close() }
})

test('disconnect deletes the user\'s tokens and only theirs', async () => {
  const h = await harness()
  try {
    await connected(h)
    assert.equal(await h.svc.disconnect(BIA, 'crm'), false)
    assert.equal(h.store.tokens.size, 1)
    assert.equal(await h.svc.disconnect(ANA, 'crm'), true)
    assert.equal(h.store.tokens.size, 0)
  } finally { await h.close() }
})

// ---- QA r1 ------------------------------------------------------------------------------------------------------------------------------------

test('single use holds across services that share the ledger (replicas), and a refused attempt consumes nothing', async () => {
  const h = await harness()
  try {
    const replica = createOAuthService({ store: h.store as any, cfg: () => cfg, key: () => KEY, now: () => h.clock.t, redirectBase: () => BASE })
    const a = await h.authorize()
    await assert.rejects(replica.complete(BIA, { code: a.code, state: a.state, nonce: a.nonce }), { code: 'state_mismatch' })
    assert.equal(h.store.shared.used.size, 0, 'a refused attempt burns nothing')
    await h.svc.complete(ANA, { code: a.code, state: a.state, nonce: a.nonce })
    await assert.rejects(replica.complete(ANA, { code: a.code, state: a.state, nonce: a.nonce }), { code: 'state_used' })
    assert.equal(h.idp.tokenRequests().length, 1)
    assert.match([...h.store.shared.used][0]!, /^[0-9a-f]{64}$/, 'the ledger holds a digest, never the nonce')
    assert.ok(![...h.store.shared.used].some((id) => id === a.nonce))
  } finally { await h.close() }
})

test('a ledger that cannot be reached fails closed: nothing is exchanged', async () => {
  const h = await harness()
  try {
    const a = await h.authorize()
    h.store.consumeState = async () => { throw new Error('db down') }
    await assert.rejects(h.svc.complete(ANA, { code: a.code, state: a.state, nonce: a.nonce }), { code: 'exchange_failed' })
    assert.equal(h.idp.tokenRequests().length, 0)
    assert.equal(h.store.tokens.size, 0)
  } finally { await h.close() }
})

test('checkReturn: the same binding as complete, and it consumes nothing', async () => {
  const h = await harness()
  try {
    const a = await h.authorize()
    h.svc.checkReturn(ANA, { state: a.state, nonce: a.nonce, provider: 'crm' })
    assert.throws(() => h.svc.checkReturn(BIA, { state: a.state, nonce: a.nonce }), { code: 'state_mismatch' })
    assert.throws(() => h.svc.checkReturn(ANA, { state: a.state, nonce: 'other' }), { code: 'state_mismatch' })
    assert.throws(() => h.svc.checkReturn(ANA, { state: a.state, nonce: a.nonce, provider: 'other' }), { code: 'state_mismatch' })
    assert.throws(() => h.svc.checkReturn(ANA, { state: 'forged', nonce: a.nonce }), { code: 'invalid_state' })
    assert.throws(() => h.svc.checkReturn(ANA, { state: undefined, nonce: a.nonce }), { code: 'invalid_state' })
    assert.equal(h.store.shared.used.size, 0)
    await h.svc.complete(ANA, { code: a.code, state: a.state, nonce: a.nonce })
    h.clock.t += 11 * 60_000
    assert.throws(() => h.svc.checkReturn(ANA, { state: a.state, nonce: a.nonce }), { code: 'state_expired' })
  } finally { await h.close() }
})

test('a refused refresh deletes only the version it refreshed; a newer credential saved meanwhile is the answer', async () => {
  const h = await harness()
  try {
    const first = await connected(h)
    h.idp.scenario = 'revoked'
    h.clock.t += 3600_001
    // the other replica saves a rotated credential in the window between this one's re-read and its delete
    const real = h.store.deleteToken.bind(h.store)
    h.store.deleteToken = async (w: any, id: string, o?: { ifVersion?: string }) => {
      await h.store.saveToken(w, id, { accessToken: 'fresh-access', refreshToken: 'fresh-refresh', expiresAt: h.clock.t + 3600_000 })
      return real(w, id, o)
    }
    const a = await h.svc.accessFor(ANA, 'crm')
    assert.equal(a.token, 'fresh-access')
    assert.equal(h.store.tokens.get('ana@example.com|crm').accessToken, 'fresh-access', 'the row is the newer one')
    assert.notEqual(first.access, 'fresh-access')
  } finally { await h.close() }
})

// ---- QA r2 (D123): after a compare-and-delete MISS the newer credential is judged like any other ----------------------------------------------------

/** the other replica saves `row` between this one's re-read and its delete, once per call number in `onCall` (1-based); the real compare-and-delete follows */
function racingDelete(h: Awaited<ReturnType<typeof harness>>, onCall: Record<number, { accessToken: string; refreshToken: string | null; expiresAt: number }>) {
  const real = h.store.deleteToken.bind(h.store)
  const tried: (string | undefined)[] = []
  h.store.deleteToken = async (w: any, id: string, o?: { ifVersion?: string }) => {
    tried.push(o?.ifVersion)
    const saved = onCall[tried.length]
    if (saved) await h.store.saveToken(w, id, saved)
    return real(w, id, o)
  }
  return tried
}
const refreshRequests = (h: Awaited<ReturnType<typeof harness>>) => h.idp.tokenRequests().filter((r: any) => r.form.grant_type === 'refresh_token')

test('a newer credential that EXPIRED during the race is never returned: it is refreshed once with its own refresh token', async () => {
  const h = await harness()
  try {
    const first = await connected(h)
    h.idp.revokeRefresh(first.refresh) // this replica's refresh is refused: another replica already rotated it ...
    h.idp.grantRefresh('newer-refresh') // ... and the provider honours the rotated one
    h.clock.t += 3600_001
    const tried = racingDelete(h, { 1: { accessToken: 'expired-access', refreshToken: 'newer-refresh', expiresAt: h.clock.t - 1000 } })
    const a = await h.svc.accessFor(ANA, 'crm')
    assert.notEqual(a.token, 'expired-access', 'an expired token is never sent')
    assert.notEqual(a.token, first.access)
    assert.deepEqual(refreshRequests(h).map((r: any) => r.form.refresh_token), [first.refresh, 'newer-refresh'], 'the original, then the newer one, once')
    assert.equal(h.store.tokens.get('ana@example.com|crm').accessToken, a.token, 'the renewed credential is the stored one')
    assert.equal(tried.length, 1, 'nothing was deleted by the retry')
  } finally { await h.close() }
})

test('the newer credential is also refused: auth_required, at most ONE extra refresh, and each delete names exactly the version it tried', async () => {
  const h = await harness()
  try {
    await connected(h)
    h.idp.scenario = 'revoked' // every refresh is invalid_grant, including the second
    h.clock.t += 3600_001
    const first = h.store.tokens.get('ana@example.com|crm').version
    const tried = racingDelete(h, { 1: { accessToken: 'expired-access', refreshToken: 'newer-refresh', expiresAt: h.clock.t - 1000 } })
    await assert.rejects(h.svc.accessFor(ANA, 'crm'), { code: 'auth_required', reason: 'oauth_expired' })
    assert.deepEqual(refreshRequests(h).map((r: any) => r.form.refresh_token).filter((t: string) => t === 'newer-refresh').length, 1, 'the newer refresh token is tried once')
    assert.equal(refreshRequests(h).length, 2, 'the original refresh and exactly one more: no loop')
    assert.equal(tried.length, 2)
    assert.equal(tried[0], first, 'the first delete names the version it refreshed')
    assert.notEqual(tried[1], first, 'the second names the newer version it refreshed, not the old one')
    assert.equal(h.store.tokens.size, 0, 'only the refused newer credential is gone (by its own version)')
  } finally { await h.close() }
})

test('no credential saved after the retry started is deleted by it: a yet-newer VALID one is the answer', async () => {
  const h = await harness()
  try {
    await connected(h)
    h.idp.scenario = 'revoked'
    h.clock.t += 3600_001
    racingDelete(h, {
      1: { accessToken: 'expired-access', refreshToken: 'newer-refresh', expiresAt: h.clock.t - 1000 },
      2: { accessToken: 'third-access', refreshToken: 'third-refresh', expiresAt: h.clock.t + 3600_000 },
    })
    const a = await h.svc.accessFor(ANA, 'crm')
    assert.equal(a.token, 'third-access')
    assert.equal(h.store.tokens.get('ana@example.com|crm').accessToken, 'third-access', 'the third credential is still stored')
    assert.equal(refreshRequests(h).length, 2)
  } finally { await h.close() }
})

test('a newer credential that expired and has no refresh token cannot be renewed: auth_required, no second request', async () => {
  const h = await harness()
  try {
    await connected(h)
    h.idp.scenario = 'revoked'
    h.clock.t += 3600_001
    racingDelete(h, { 1: { accessToken: 'expired-access', refreshToken: null, expiresAt: h.clock.t - 1000 } })
    // the save keeps the stored refresh token when the new one is null (the store's COALESCE), so clear it the way a real "no refresh" row would be
    const real = h.store.getToken.bind(h.store)
    h.store.getToken = async (w: any, id: string) => { const t = await real(w, id); return t && t.accessToken === 'expired-access' ? { ...t, refreshToken: null } : t }
    await assert.rejects(h.svc.accessFor(ANA, 'crm'), { code: 'auth_required', reason: 'oauth_expired' })
    assert.equal(refreshRequests(h).length, 1, 'only the original refresh went out')
  } finally { await h.close() }
})

// --- merged from a2aOauth-expired-concurrent-refresh.qa.test.ts (QA round; kept verbatim, wrapped so its helpers stay scoped) ---
describe('expired-concurrent-refresh.qa', () => {
const gate = () => {
  let open!: () => void
  const promise = new Promise<void>((resolve) => { open = resolve })
  return { promise, open }
}

test('a refused stale refresh never returns a newer credential that expired during the race', async () => {
  const firstRequest = gate()
  const secondRequest = gate()
  const releaseFirstResponse = gate()
  const deleteStarted = gate()
  const releaseDelete = gate()
  const saveFinished = gate()
  let requestCount = 0
  let clock = Date.now()
  let version = 1
  let row: { version: string; accessToken: string; refreshToken: string | null; expiresAt: number | null; scopes: string[] } | null = {
    version: 'v1', accessToken: 'old-access', refreshToken: 'old-refresh', expiresAt: clock, scopes: [],
  }
  const server = http.createServer((req, res) => {
    req.resume()
    req.on('end', async () => {
      requestCount += 1
      if (requestCount === 1) {
        firstRequest.open()
        await releaseFirstResponse.promise
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ access_token: 'fresh-access', refresh_token: 'fresh-refresh', token_type: 'Bearer', expires_in: 1 }))
      } else {
        secondRequest.open()
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'invalid_grant' }))
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const provider = {
    id: 'crm', displayName: 'CRM', authorizeUrl: `http://127.0.0.1:${address.port}/authorize`,
    tokenUrl: `http://127.0.0.1:${address.port}/token`, clientId: 'client', scopes: [],
    hostPatterns: ['api.crm.example.com'], clientSecretRef: null, clientAuth: 'post' as const,
  }
  const store = {
    async provider() { return provider },
    async getToken() { return row && { ...row } },
    async saveToken(_who: unknown, _id: string, tokens: { accessToken: string; refreshToken?: string | null; expiresAt?: number | null; scopes?: string[] }) {
      row = { version: `v${++version}`, accessToken: tokens.accessToken, refreshToken: tokens.refreshToken ?? row?.refreshToken ?? null, expiresAt: tokens.expiresAt ?? null, scopes: tokens.scopes ?? [] }
      saveFinished.open()
    },
    async deleteToken(_who: unknown, _id: string, opts?: { ifVersion?: string }) {
      deleteStarted.open()
      await releaseDelete.promise
      if (!row || (opts?.ifVersion !== undefined && row.version !== opts.ifVersion)) return false
      row = null
      return true
    },
    async consumeState() { return true },
    async connections() { return [] },
  }
  const deps = { store: store as any, key: () => Buffer.alloc(32, 7), now: () => clock, cfg: () => a2aConfig({ A2A_ALLOW_INSECURE_LOCAL: '1' }), redirectBase: () => 'https://prism.example.com' }
  const first = createOAuthService(deps)
  const second = createOAuthService(deps)
  const who = { email: 'ana@example.com', token: 'unused' }
  try {
    const calls = [first.accessFor(who, 'crm'), second.accessFor(who, 'crm')]
    await Promise.all([firstRequest.promise, secondRequest.promise])
    await deleteStarted.promise
    releaseFirstResponse.open()
    await saveFinished.promise
    clock += 2000
    releaseDelete.open()
    const results = await Promise.allSettled(calls)
    const staleRefusal = results[1]
    assert.ok(staleRefusal)
    assert.equal(staleRefusal.status, 'rejected', 'the stale refusal must not return a credential that is already expired')
  } finally {
    releaseFirstResponse.open()
    releaseDelete.open()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})
})

// --- merged from a2aOauth-refresh-race.qa.test.ts (QA round; kept verbatim, wrapped so its helpers stay scoped) ---
describe('refresh-race.qa', () => {
const gate = () => {
  let open!: () => void
  const promise = new Promise<void>((resolve) => { open = resolve })
  return { promise, open }
}

test('a stale replica invalid_grant cannot delete the token another replica just rotated', async () => {
  const firstRequest = gate()
  const secondRequest = gate()
  const releaseFirstResponse = gate()
  const deleteStarted = gate()
  const releaseDelete = gate()
  const saveFinished = gate()
  let requestCount = 0
  let version = 1
  let row: { version: string; accessToken: string; refreshToken: string | null; expiresAt: number | null; scopes: string[] } | null = {
    version: 'v1', accessToken: 'old-access', refreshToken: 'old-refresh', expiresAt: Date.now(), scopes: [],
  }
  const server = http.createServer((req, res) => {
    req.resume()
    req.on('end', async () => {
      requestCount += 1
      if (requestCount === 1) {
        firstRequest.open()
        await releaseFirstResponse.promise
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ access_token: 'fresh-access', refresh_token: 'fresh-refresh', token_type: 'Bearer', expires_in: 3600 }))
      } else {
        secondRequest.open()
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'invalid_grant' }))
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const provider = {
    id: 'crm', displayName: 'CRM', authorizeUrl: `http://127.0.0.1:${address.port}/authorize`,
    tokenUrl: `http://127.0.0.1:${address.port}/token`, clientId: 'client', scopes: [],
    hostPatterns: ['api.crm.example.com'], clientSecretRef: null, clientAuth: 'post' as const,
  }
  const store = {
    async provider() { return provider },
    async providers() { return [provider] },
    async getToken() { return row && { ...row } },
    async saveToken(_who: unknown, _id: string, tokens: { accessToken: string; refreshToken?: string | null; expiresAt?: number | null; scopes?: string[] }) {
      row = { version: `v${++version}`, accessToken: tokens.accessToken, refreshToken: tokens.refreshToken ?? row?.refreshToken ?? null, expiresAt: tokens.expiresAt ?? null, scopes: tokens.scopes ?? [] }
      saveFinished.open()
    },
    // compare-and-delete, decided when the statement runs (after the other replica's save), as one SQL statement is
    async deleteToken(_who: unknown, _id: string, opts?: { ifVersion?: string }) {
      deleteStarted.open()
      await releaseDelete.promise
      if (!row || (opts?.ifVersion !== undefined && row.version !== opts.ifVersion)) return false
      row = null
      return true
    },
    async consumeState() { return true },
    async connections() { return [] },
  }
  const now = Date.now()
  const deps = { store: store as any, key: () => Buffer.alloc(32, 7), now: () => now, cfg: () => a2aConfig({ A2A_ALLOW_INSECURE_LOCAL: '1' }), redirectBase: () => 'https://prism.example.com' }
  const first = createOAuthService(deps)
  const second = createOAuthService(deps)
  const who = { email: 'ana@example.com', token: 'unused' }
  try {
    const calls = [first.accessFor(who, 'crm'), second.accessFor(who, 'crm')]
    await Promise.all([firstRequest.promise, secondRequest.promise])
    await deleteStarted.promise
    releaseFirstResponse.open()
    await saveFinished.promise
    releaseDelete.open()
    await Promise.allSettled(calls)
    assert.equal(row?.accessToken, 'fresh-access')
    assert.equal(row?.refreshToken, 'fresh-refresh')
  } finally {
    releaseFirstResponse.open()
    releaseDelete.open()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})
})

// --- merged from a2aOauth-replay.qa.test.ts (QA round; kept verbatim, wrapped so its helpers stay scoped) ---
describe('replay.qa', () => {
test('a callback state is single-use across OAuth service replicas', async () => {
  let tokenRequests = 0
  const server = http.createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      tokenRequests += 1
      res.writeHead(tokenRequests === 1 ? 200 : 400, { 'content-type': 'application/json' })
      res.end(JSON.stringify(tokenRequests === 1
        ? { access_token: 'access', refresh_token: 'refresh', token_type: 'Bearer', expires_in: 3600 }
        : { error: 'invalid_grant' }))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const provider = {
    id: 'crm', displayName: 'CRM', authorizeUrl: `http://127.0.0.1:${address.port}/authorize`,
    tokenUrl: `http://127.0.0.1:${address.port}/token`, clientId: 'client', scopes: [],
    hostPatterns: ['api.crm.example.com'], clientSecretRef: null, clientAuth: 'post' as const,
  }
  // the two replicas share ONE store, as they share one database: the ledger of used states is part of it (the interface the fix defines)
  const used = new Set<string>()
  const store = {
    async provider() { return provider },
    async saveToken() {},
    async consumeState(_who: unknown, id: string) { if (used.has(id)) return false; used.add(id); return true },
  }
  const deps = {
    store: store as any,
    key: () => Buffer.alloc(32, 7),
    cfg: () => a2aConfig({ A2A_ALLOW_INSECURE_LOCAL: '1' }),
    redirectBase: () => 'https://prism.example.com',
  }
  const firstReplica = createOAuthService(deps)
  const secondReplica = createOAuthService(deps)
  const who = { email: 'ana@example.com', token: 'unused' }
  try {
    const begun = await firstReplica.begin(who, 'crm', null)
    const state = new URL(begun.url).searchParams.get('state')
    assert.ok(state)
    await firstReplica.complete(who, { code: 'single-use-code', state, nonce: begun.nonce, provider: 'crm' })
    const replayError = await secondReplica.complete(who, { code: 'single-use-code', state, nonce: begun.nonce, provider: 'crm' })
      .then(() => null, (error: unknown) => error)
    assert.equal(tokenRequests, 1, 'a replay must be rejected before another token exchange')
    assert.equal(
      (replayError as { code?: string } | null)?.code,
      'state_used',
      'a callback state accepted on one replica must be rejected by every replica',
    )
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})
})
