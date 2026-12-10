// A loopback OAuth 2.0 authorization server for the offline tests (agents-t11): the authorization, token and refresh endpoints of one provider, over plain
// http on 127.0.0.1 (a test runs the real code under `A2A_ALLOW_INSECURE_LOCAL=1` and never reaches a network). It enforces what a real IdP does, so a test
// that passes here proves the client sent the right thing:
//   - /authorize needs response_type=code, a client_id, a redirect_uri and PKCE S256; it approves at once and answers 302 to `redirect_uri?code&state`
//     (`stub.approve(authorizeUrl)` plays the user's browser: it returns that Location without following it);
//   - /token (authorization_code) checks the code is known and unused, the redirect_uri and client_id are the ones /authorize saw, and
//     base64url(sha256(code_verifier)) equals the challenge; (refresh_token) checks the refresh token and rotates it when `rotate` is on.
//
//   const idp = await startOauthStub({ expiresIn: 3600, clientSecret: 's3cret' })
//   idp.authorizeUrl, idp.tokenUrl, idp.host ('127.0.0.1:<port>')
//   idp.requests            every request it saw: { method, path, headers, query, form }, in order
//   idp.scenario = 'ok' | 'revoked' (refresh answers 400 invalid_grant) | 'http500' (token endpoint 500) | 'badjson' | 'no_expiry'
//   idp.issued              the tokens it handed out: [{ access, refresh, grant }]
//   await idp.close()
import http from 'node:http'
import { createHash, randomBytes } from 'node:crypto'

const b64url = (buf) => Buffer.from(buf).toString('base64url')
const rand = (p) => `${p}_${randomBytes(9).toString('hex')}`

export async function startOauthStub(opts = {}) {
  /** @type {any} */
  const stub = {
    scenario: opts.scenario ?? 'ok',
    expiresIn: opts.expiresIn ?? 3600,
    rotate: opts.rotate ?? true,
    clientId: opts.clientId ?? 'prism-client',
    clientSecret: opts.clientSecret ?? null,
    sub: opts.sub ?? 'subject-123',
    requests: [],
    issued: [],
  }
  const codes = new Map() // code → { challenge, redirect, clientId, scope, used }
  const refreshTokens = new Set()

  const json = (res, status, body) => {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
    res.end(JSON.stringify(body))
  }
  const idToken = () => `${b64url('{"alg":"none"}')}.${b64url(JSON.stringify({ sub: stub.sub, iss: stub.issuer }))}.`

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x')
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      const form = raw && /urlencoded/.test(req.headers['content-type'] ?? '') ? Object.fromEntries(new URLSearchParams(raw)) : null
      stub.requests.push({ method: req.method, path: url.pathname, headers: { ...req.headers }, query: Object.fromEntries(url.searchParams), form })

      if (req.method === 'GET' && url.pathname === '/authorize') {
        const q = url.searchParams
        const redirect = q.get('redirect_uri')
        if (q.get('response_type') !== 'code' || !q.get('client_id') || !redirect || q.get('code_challenge_method') !== 'S256' || !q.get('code_challenge') || !q.get('state')) {
          return json(res, 400, { error: 'invalid_request' })
        }
        const code = rand('code')
        codes.set(code, { challenge: q.get('code_challenge'), redirect, clientId: q.get('client_id'), scope: q.get('scope') ?? '', used: false })
        const back = new URL(redirect)
        back.searchParams.set('code', code)
        back.searchParams.set('state', q.get('state'))
        res.writeHead(302, { location: back.toString() })
        return res.end()
      }

      if (req.method === 'POST' && url.pathname === '/token') {
        if (stub.scenario === 'http500') return json(res, 500, { error: 'server_error' })
        if (stub.scenario === 'badjson') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('not json {') }
        const f = form ?? {}
        // client authentication: HTTP Basic or the form (client_secret_post); a configured secret is required
        let cid = f.client_id
        let secret = f.client_secret
        const basic = /^Basic (.+)$/i.exec(String(req.headers.authorization ?? ''))
        if (basic) {
          const [a, ...b] = Buffer.from(basic[1], 'base64').toString('utf8').split(':')
          cid = decodeURIComponent(a)
          secret = decodeURIComponent(b.join(':'))
        }
        if (cid !== stub.clientId || (stub.clientSecret !== null && secret !== stub.clientSecret)) return json(res, 401, { error: 'invalid_client' })

        if (f.grant_type === 'authorization_code') {
          const c = codes.get(f.code)
          if (!c || c.used) return json(res, 400, { error: 'invalid_grant' })
          c.used = true
          const challenge = b64url(createHash('sha256').update(String(f.code_verifier ?? '')).digest())
          if (c.redirect !== f.redirect_uri || c.clientId !== cid || challenge !== c.challenge) return json(res, 400, { error: 'invalid_grant' })
          const access = rand('at')
          const refresh = rand('rt')
          refreshTokens.add(refresh)
          stub.issued.push({ access, refresh, grant: 'authorization_code' })
          const body = { access_token: access, refresh_token: refresh, token_type: 'Bearer', scope: c.scope, id_token: idToken() }
          if (stub.scenario !== 'no_expiry') body.expires_in = stub.expiresIn
          return json(res, 200, body)
        }
        if (f.grant_type === 'refresh_token') {
          if (stub.scenario === 'revoked' || !refreshTokens.has(f.refresh_token)) return json(res, 400, { error: 'invalid_grant' })
          const access = rand('at')
          const body = { access_token: access, token_type: 'Bearer', expires_in: stub.expiresIn }
          let refresh = f.refresh_token
          if (stub.rotate) {
            refreshTokens.delete(f.refresh_token)
            refresh = rand('rt')
            refreshTokens.add(refresh)
            body.refresh_token = refresh
          }
          stub.issued.push({ access, refresh, grant: 'refresh_token' })
          return json(res, 200, body)
        }
        return json(res, 400, { error: 'unsupported_grant_type' })
      }
      json(res, 404, { error: 'not_found' })
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  stub.port = server.address().port
  stub.host = `127.0.0.1:${stub.port}`
  stub.issuer = `http://${stub.host}`
  stub.authorizeUrl = `${stub.issuer}/authorize`
  stub.tokenUrl = `${stub.issuer}/token`
  /** The user's browser at the authorization page: approves and returns the Location the IdP redirects to (not followed). */
  stub.approve = async (authorizeUrl) => {
    const r = await fetch(authorizeUrl, { redirect: 'manual' })
    return { status: r.status, location: r.headers.get('location') }
  }
  /** a refresh token the provider honours / stops honouring (what another replica's rotation, or a revocation, looks like to this one) */
  stub.grantRefresh = (t) => void refreshTokens.add(t)
  stub.revokeRefresh = (t) => void refreshTokens.delete(t)
  stub.tokenRequests = () => stub.requests.filter((r) => r.path === '/token')
  stub.close = () => new Promise((resolve) => { server.closeAllConnections(); server.close(() => resolve()) })
  return stub
}
