// A fake Databricks OIDC token endpoint + SCIM `Me` on a loopback HTTP server (sched-g-t2, design-schedules-jobs.md §15.4). No real Databricks call is ever made.
//
// It models the documented behavior the offline grant is built on (every line of it is an assumption listed under "Checked by T0" in the PR):
//   POST /oidc/v1/token   public client (client_id in the body, no Authorization header); grant_type authorization_code (PKCE S256) and refresh_token. A refresh token is SINGLE USE: presenting one again
//                         (or an unknown one) is 400 invalid_grant. Each refresh returns a NEW refresh token (rotation) unless `rotate` is off.
//   GET /api/2.0/preview/scim/v2/Me   Bearer access token -> { userName, active, groups }
//
// Every secret it hands out is recorded in `issued` so a test can assert none of them ever reaches a log or an error.
import http from 'node:http'
import { createHash, randomBytes } from 'node:crypto'

const rnd = (p) => `${p}-${randomBytes(12).toString('hex')}`
const b64url = (s) => Buffer.from(s).toString('base64url')

/**
 * @param {{ clientId?: string, rotate?: boolean, scope?: string | null, expiresIn?: number }} [opts]
 */
export async function startFakeOidc(opts = {}) {
  const clientId = opts.clientId ?? 'fake-client-id'
  const state = {
    clientId,
    rotate: opts.rotate !== false,
    /** the `scope` the token replies echo; null = omit the field */
    scope: opts.scope === undefined ? null : opts.scope,
    expiresIn: opts.expiresIn ?? 3600,
    /** email -> { active, userName } of the platform's users */
    users: new Map(),
    codes: new Map(),
    refreshTokens: new Map(),
    /** how many times a spent refresh token was presented again (each one revoked its family) */
    reuses: 0,
    accessTokens: new Map(),
    /** { grant, refresh?, authOk, body } of every request to the token endpoint */
    tokenCalls: /** @type {any[]} */ ([]),
    scimCalls: 0,
    inflight: 0,
    maxInflight: 0,
    issued: new Set(),
    /** next token-endpoint behavior: 'ok' | '503' | 'invalid_grant' | 'revoked' | 'invalid_client' | 'hang' | 'garbage' */
    nextToken: /** @type {string[]} */ ([]),
    delayMs: 0,
    /** optional condition-controlled response barrier for concurrency tests */
    tokenGate: /** @type {(() => Promise<void>) | null} */ (null),
    /** next SCIM behavior: 'ok' | '503' | '401' */
    nextScim: /** @type {string[]} */ ([]),
    /** called when SCIM is hit, before it answers: lets a test look at the database at that moment */
    onScim: /** @type {(() => Promise<void> | void) | null} */ (null),
    /** called once the token endpoint is about to answer 200 */
    onTokenOk: /** @type {(() => void) | null} */ (null)
  }

  function user(email) {
    if (!state.users.has(email)) state.users.set(email, { active: true, userName: email })
    return state.users.get(email)
  }
  function idToken(email) {
    return `${b64url('{"alg":"none"}')}.${b64url(JSON.stringify({ email, sub: email }))}.`
  }
  function reply(res, status, body) {
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(typeof body === 'string' ? body : JSON.stringify(body))
  }
  function issue(email, scope, family = rnd('fam')) {
    const access = rnd('fake-access')
    const refresh = rnd('fake-refresh')
    state.issued.add(access)
    state.issued.add(refresh)
    state.accessTokens.set(access, email)
    state.refreshTokens.set(refresh, { email, used: false, scope, family, revoked: false })
    return { access, refresh }
  }
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

  async function handleToken(req, res, raw) {
    const form = new URLSearchParams(raw)
    const auth = req.headers.authorization ?? ''
    // a PUBLIC client (D-5): no client authentication at all. The client id rides in the body, and there is no Authorization header and no client_secret
    const authOk = !auth && form.get('client_id') === clientId && !form.has('client_secret')
    state.tokenCalls.push({ grant: form.get('grant_type'), refresh: form.get('refresh_token'), authOk, body: raw, inUrl: req.url })
    state.inflight++
    state.maxInflight = Math.max(state.maxInflight, state.inflight)
    try {
      // the scripted outcome belongs to THIS request: taken on arrival, never after the delay, so a request abandoned by its client (aborted, timed out) and still
      // sleeping cannot take the next test's queued outcome
      const mode = state.nextToken.shift() ?? 'ok'
      if (state.tokenGate) await state.tokenGate()
      else if (state.delayMs) await sleep(state.delayMs)
      if (mode === 'hang') return await new Promise(() => {})
      if (mode === '503') return reply(res, 503, { error: 'temporarily_unavailable' })
      if (mode === 'garbage') return reply(res, 200, '<html>not json</html>')
      if (mode === 'invalid_client') return reply(res, 401, { error: 'invalid_client' })
      if (mode === 'invalid_grant') return reply(res, 400, { error: 'invalid_grant', error_description: 'the refresh token is expired' })
      if (mode === 'revoked') return reply(res, 400, { error: 'invalid_grant', error_description: 'the refresh token was revoked' })
      if (!authOk) return reply(res, 401, { error: 'invalid_client' })
      const grant = form.get('grant_type')
      let email, scope
      if (grant === 'authorization_code') {
        const c = state.codes.get(form.get('code'))
        state.codes.delete(form.get('code'))
        const verifier = form.get('code_verifier') ?? ''
        if (!c || createHash('sha256').update(verifier).digest('base64url') !== c.challenge) return reply(res, 400, { error: 'invalid_grant' })
        email = c.email
        scope = c.scope
      } else if (grant === 'refresh_token') {
        const r = state.refreshTokens.get(form.get('refresh_token'))
        // Q-k (live): once a refresh token is spent, presenting it again REVOKES THE WHOLE FAMILY (the then-current token dies too). The ~1 s grace window the
        // platform showed is deliberately not modelled: nothing may build on it
        if (r && r.used && state.rotate) {
          for (const t of state.refreshTokens.values()) if (t.family === r.family) t.revoked = true
          state.reuses++
        }
        if (!r || r.revoked || (r.used && state.rotate)) return reply(res, 400, { error: 'invalid_grant', error_description: 'the refresh token is expired' })
        r.used = true
        email = r.email
        scope = r.scope
      } else return reply(res, 400, { error: 'unsupported_grant_type' })
      const { access, refresh } = issue(email, scope, grant === 'refresh_token' ? state.refreshTokens.get(form.get('refresh_token')).family : undefined)
      state.onTokenOk?.()
      const out = { access_token: access, token_type: 'Bearer', expires_in: state.expiresIn, id_token: idToken(email) }
      const echo = state.scope ?? scope
      if (echo !== null && echo !== undefined) out.scope = echo
      if (grant === 'authorization_code' || state.rotate) out.refresh_token = refresh
      return reply(res, 200, out)
    } finally {
      state.inflight--
    }
  }

  async function handleScim(req, res) {
    state.scimCalls++
    await state.onScim?.()
    const mode = state.nextScim.shift() ?? 'ok'
    if (mode === '503') return reply(res, 503, {})
    const m = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')
    const email = m && state.accessTokens.get(m[1])
    if (mode === '401' || !email) return reply(res, 401, { detail: 'invalid token' })
    const u = user(email)
    return reply(res, 200, { userName: u.userName, active: u.active, groups: [{ display: 'users' }] })
  }

  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      const path = (req.url ?? '').split('?')[0]
      const p =
        req.method === 'POST' && path === '/oidc/v1/token'
          ? handleToken(req, res, raw)
          : req.method === 'GET' && path === '/api/2.0/preview/scim/v2/Me'
            ? handleScim(req, res)
            : Promise.resolve(reply(res, 404, {}))
      p.catch(() => {
        try {
          res.destroy()
        } catch {
          /* gone */
        }
      })
    })
  })
  const sockets = new Set()
  server.on('connection', (s) => {
    sockets.add(s)
    s.on('close', () => sockets.delete(s))
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const host = `http://127.0.0.1:${server.address().port}`

  return {
    host,
    state,
    /** a platform user the SCIM `Me` answers for */
    user,
    /** what the authorize endpoint would do: a one-use code bound to the PKCE challenge of a `begin` URL */
    authorize(authorizeUrl, email, scopeOverride) {
      const u = new URL(authorizeUrl)
      const code = rnd('fake-code')
      state.issued.add(code)
      const scope = scopeOverride === undefined ? u.searchParams.get('scope') : scopeOverride
      state.codes.set(code, { email, challenge: u.searchParams.get('code_challenge'), scope })
      user(email)
      return { code, state: u.searchParams.get('state') ?? '' }
    },
    /** a grant the platform issued earlier: the refresh token to seal in a row */
    issueRefresh(email, scope) {
      user(email)
      return issue(email, scope).refresh
    },
    async close() {
      for (const s of sockets) s.destroy()
      await new Promise((r) => server.close(r))
    }
  }
}
