// The token exchange behind the Genie full-result export (item 34, D30, invariants I2 and I3).
//
// Read-only is enforced by Databricks: the export statement runs with the caller's token exchanged for `sql:restricted-query` at the workspace's
// own /oidc/v1/token (probe P1, scripts/probe/genie-export-readonly.mjs: exchange accepted for a user OAuth token, scope returned exactly as asked,
// DML/DDL refused in "read-only session mode"). This file proves the exchange FAILS CLOSED: anything but exactly the restricted scope back is an
// error, and the caller's own token never becomes a fallback. A local HTTP server plays the workspace; no real workspace is called.
//
//   node --test server/domains/genie/genieReadOnlyToken.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'

import { exchangeForRestrictedToken, RESTRICTED_SCOPE } from './genieReadOnlyToken.ts'
import { setLogWriter } from '../../log.ts'

type Loose = any // eslint-disable-line @typescript-eslint/no-explicit-any -- request bodies of the mock server

const SUBJECT = 'subject-token-not-a-secret-0123456789abcdef0123456789abcdef'
const MINTED = 'minted-token-not-a-secret-fedcba9876543210fedcba9876543210'
const jwt = (claims: Loose) => `${Buffer.from('{"alg":"none"}').toString('base64url')}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig`

interface Seen { method?: string; url?: string; headers: http.IncomingHttpHeaders; form: URLSearchParams }
type Handler = (seen: Seen, res: http.ServerResponse, n: number) => void

async function workspace(handler: Handler) {
  const seen: Seen[] = []
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const s: Seen = { method: req.method, url: req.url, headers: req.headers, form: new URLSearchParams(Buffer.concat(chunks).toString('utf8')) }
      seen.push(s)
      handler(s, res, seen.length)
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const host = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return { host, seen, close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()) }) }
}
const reply = (res: http.ServerResponse, status: number, body: Loose) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(typeof body === 'string' ? body : JSON.stringify(body)) }
const okBody = (over: Loose = {}) => ({ access_token: MINTED, scope: RESTRICTED_SCOPE, expires_in: 3600, token_type: 'Bearer', ...over })

async function run(handler: Handler, opts: Loose = {}): Promise<Loose> {
  const ws = await workspace(handler)
  const lines: string[] = []
  const prev = setLogWriter((l) => lines.push(String(l)))
  try {
    const outcome = await exchangeForRestrictedToken({ host: ws.host, token: SUBJECT, timeoutMs: 1500, ...opts }).then((token) => ({ token }), (error: Error & { code?: string }) => ({ error }))
    return { ...outcome, seen: ws.seen, lines, host: ws.host }
  } finally {
    setLogWriter(prev)
    await ws.close()
  }
}
const refused = (r: Loose, what: string) => {
  assert.ok(r.error, `${what}: must be refused, got a token`)
  assert.equal(r.error.code, 'readonly_unavailable', what)
  assert.equal(r.token, undefined)
}

test('the scope is the restricted one and nothing else', () => {
  assert.equal(RESTRICTED_SCOPE, 'sql:restricted-query')
})

test('the request: POST to the workspace token endpoint, form-encoded, the caller token as the subject, the restricted scope, no Authorization header', async () => {
  const r = await run((_s, res) => reply(res, 200, okBody()))
  assert.equal(r.token, MINTED)
  assert.equal(r.seen.length, 1)
  const [s] = r.seen
  assert.equal(s!.method, 'POST')
  assert.equal(s!.url, '/oidc/v1/token')
  assert.match(String(s!.headers['content-type']), /application\/x-www-form-urlencoded/)
  assert.equal(s!.headers.authorization, undefined, 'the subject token travels in the body only')
  assert.equal(s!.form.get('grant_type'), 'urn:ietf:params:oauth:grant-type:token-exchange')
  assert.equal(s!.form.get('subject_token'), SUBJECT)
  assert.equal(s!.form.get('subject_token_type'), 'urn:ietf:params:oauth:token-type:jwt')
  assert.equal(s!.form.get('requested_token_type'), 'urn:ietf:params:oauth:token-type:access_token')
  assert.equal(s!.form.get('scope'), 'sql:restricted-query')
})

test('a trailing slash on the host is fine; a host that is not an http(s) URL, or an empty token, makes no request at all', async () => {
  const ws = await workspace((_s, res) => reply(res, 200, okBody()))
  try {
    assert.equal(await exchangeForRestrictedToken({ host: `${ws.host}/`, token: SUBJECT, timeoutMs: 1500 }), MINTED)
    for (const bad of [{ host: '', token: SUBJECT }, { host: 'adb-1.example.com', token: SUBJECT }, { host: 'ftp://x.example.com', token: SUBJECT }, { host: ws.host, token: '' }]) {
      await assert.rejects(exchangeForRestrictedToken({ ...bad, timeoutMs: 500 }), (e: Loose) => e.code === 'readonly_unavailable')
    }
    assert.equal(ws.seen.length, 1, 'only the good call reached the workspace')
  } finally {
    await ws.close()
  }
})

test('I2: an HTTP error from the endpoint is a refusal (400, 401, 403, 429, 500), logged with its status and OAuth error code only', async () => {
  for (const status of [400, 401, 403, 429, 500]) {
    const r = await run((_s, res) => reply(res, status, { error: 'invalid_request', error_description: `echo of ${SUBJECT}` }))
    refused(r, `HTTP ${status}`)
    const line = r.lines.find((l: string) => l.includes('genie_readonly_exchange_failed'))
    assert.ok(line, `HTTP ${status}: a log line says the exchange failed`)
    assert.match(line!, new RegExp(`"status":${status}`))
    assert.match(line!, /invalid_request/)
    assert.ok(!r.lines.join('\n').includes(SUBJECT.slice(0, 20)), 'no token, not even echoed by the endpoint, reaches a log')
  }
})

test('I2: a scope other than EXACTLY the restricted one is a refusal: broader, wider, a different modifier, empty', async () => {
  for (const scope of ['sql', 'all-apis', 'sql:restricted-query all-apis', 'sql:restricted-query sql', 'sql:read:restricted-query', 'sql:restricted-query-x', '', 'SQL:RESTRICTED-QUERY']) {
    refused(await run((_s, res) => reply(res, 200, okBody({ scope }))), `scope ${JSON.stringify(scope)}`)
  }
})

test('I2: with no scope in the response the token\'s own scope claim decides; a wrong claim, a claim with extras, or no claim at all is a refusal', async () => {
  const noScope = (token: string) => (_s: Seen, res: http.ServerResponse) => reply(res, 200, okBody({ scope: undefined, access_token: token }))
  const good = await run(noScope(jwt({ scope: 'sql:restricted-query' })))
  assert.ok(good.token, 'the claim says exactly the restricted scope')
  refused(await run(noScope(jwt({ scope: 'all-apis' }))), 'claim all-apis')
  refused(await run(noScope(jwt({ scope: 'sql:restricted-query sql' }))), 'claim with an extra scope')
  refused(await run(noScope(jwt({ sub: 'x' }))), 'no scope claim')
  refused(await run(noScope('opaque-token-with-no-claims')), 'an opaque token')
})

test('I2: a response that is not a usable token is a refusal: no access_token, an empty one, a non-string, a token type that is not Bearer, not JSON, empty body', async () => {
  for (const [what, body] of [
    ['no access_token', okBody({ access_token: undefined })],
    ['empty access_token', okBody({ access_token: '' })],
    ['access_token not a string', okBody({ access_token: 12345 })],
    ['token_type mac', okBody({ token_type: 'mac' })],
    ['not JSON', '<html>gateway error</html>'],
    ['empty body', ''],
    ['JSON null', 'null'],
  ] as [string, Loose][]) {
    refused(await run((_s, res) => reply(res, 200, body)), what)
  }
})

test('I2: a workspace that never answers is cut at the timeout, and a closed port is a refusal too', async () => {
  const t0 = Date.now()
  const hung = await run(() => { /* never answers */ }, { timeoutMs: 120 })
  refused(hung, 'timeout')
  assert.ok(Date.now() - t0 < 1400, `cut at the timeout, took ${Date.now() - t0} ms`)
  const ws = await workspace((_s, res) => reply(res, 200, okBody()))
  const host = ws.host
  await ws.close()
  await assert.rejects(exchangeForRestrictedToken({ host, token: SUBJECT, timeoutMs: 500 }), (e: Loose) => e.code === 'readonly_unavailable')
})

test('I3: a redirect is never followed: the subject token does not go to another host', async () => {
  const other = await workspace((_s, res) => reply(res, 200, okBody()))
  try {
    const r = await run((_s, res) => { res.writeHead(307, { location: `${other.host}/oidc/v1/token` }); res.end() })
    refused(r, 'redirect')
    assert.equal(other.seen.length, 0, 'the other host received nothing')
  } finally {
    await other.close()
  }
})

test('subject_token_type: the JWT type first; on a 400 the access_token type is tried ONCE; on any other failure there is no second try', async () => {
  const types: string[] = []
  const r = await run((s, res) => {
    types.push(String(s.form.get('subject_token_type')))
    if (s.form.get('subject_token_type')?.endsWith(':jwt')) return reply(res, 400, { error: 'invalid_request' })
    reply(res, 200, okBody())
  })
  assert.equal(r.token, MINTED)
  assert.deepEqual(types, ['urn:ietf:params:oauth:token-type:jwt', 'urn:ietf:params:oauth:token-type:access_token'])
  const both = await run((_s, res) => reply(res, 400, { error: 'invalid_request' }))
  refused(both, 'both types refused')
  assert.equal(both.seen.length, 2)
  const five = await run((_s, res) => reply(res, 503, { error: 'temporarily_unavailable' }))
  refused(five, '503')
  assert.equal(five.seen.length, 1, 'a server error is not retried with another type')
})

test('I3: neither the subject token nor the minted one is ever logged, on success or on failure', async () => {
  const ok = await run((_s, res) => reply(res, 200, okBody()))
  const bad = await run((_s, res) => reply(res, 400, { error: 'invalid_scope', error_description: `bad ${SUBJECT} ${MINTED}` }))
  for (const text of [ok.lines.join('\n'), bad.lines.join('\n')]) {
    for (const secret of [SUBJECT, MINTED, SUBJECT.slice(0, 24), MINTED.slice(0, 24)]) assert.ok(!text.includes(secret), `a token reached a log line: ${text.slice(0, 200)}`)
  }
})
